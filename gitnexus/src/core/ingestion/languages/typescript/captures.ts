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
} from './module-kind.js';
import { enumConstants, type EnumValues } from './enum-arguments.js';
import {
  recordEnumIndexKeys,
  recordIndexSignature,
  type IndexSignatures,
} from './index-signatures.js';
import { createTsIndexOperandClassifier } from './index-operand.js';
import { argumentEvidence, callRangeKey, type CallEvidence } from './argument-evidence.js';
import type { Capture, CaptureMatch, SymbolDefinition } from 'gitnexus-shared';
import { anonymousDefaultClassKeyword } from '../../class-extractors/configs/typescript-javascript.js';
import { synthesizeTsJsClassIdentity } from './class-identity.js';
import {
  findNodeAtRange,
  nodeToCapture,
  syntheticCapture,
  type SyntaxNode,
  sourceRangeKey,
} from '../../utils/ast-helpers.js';
import { interpretTsTypeBinding } from './interpret.js';
import {
  collectEsmExportEvidence,
  localExportSpecifiers,
  addEsmExportMarkerCaptures,
  recordEsmDefault,
} from '../../ts-js-export-marker.js';
import { splitImportStatement } from './import-decomposer.js';
import { getTsParser, getTsScopeQuery, tsCachedTreeMatchesGrammar } from './query.js';
import { recordCacheHit, recordCacheMiss } from './cache-stats.js';
import { synthesizeTsReceiverBinding } from './receiver-binding.js';
import {
  captureDestructuredParamNames,
  recordParamAccessGuards,
  synthesizeTsDestructuredParamBindings,
} from './param-destructuring.js';
import {
  canonicalModuleExportName,
  canonicalTypeScriptName,
  isSymbolShadowed,
  methodPropertyName,
  patternDeclaresName,
  signedNumericLiteral,
} from './identifiers.js';
import { defaultFactoryResult } from './default-factory.js';
import { unboundCallableName } from './unbound-callables.js';
import {
  recordIndexedInvocation,
  recordIndexedInvocationMember,
  type IndexedInvocations,
} from './indexed-invocations.js';
import { computeTsArityMetadata } from './arity-metadata.js';
import { isArrayMethodCallbackArrow } from './array-callback.js';
import {
  cjsExportedName,
  fixedNodeModuleFormat,
  isShadowedCjsExportAssignment,
  isUnexportedMemberAssignmentValue,
  isUndeclarableThisMemberValue,
} from './cjs-export-assignment.js';
import { hasKeyword } from '../../field-extractors/configs/helpers.js';
import { getTreeSitterBufferSize } from '../../constants.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { synthesizeCallableFlowCaptures } from '../../utils/callable-flow-captures.js';
import { synthesizeCjsModuleExports } from './cjs-module-exports.js';
import { synthesizeTsLocalImports } from './local-loaders.js';
import {
  synthesizePropertyAssignmentLoop,
  callableAssignment,
  propertyValueNode,
  isDefinitePropertyBody,
  type PropertyLoopContext,
} from './property-assignment-loop.js';
import { synthesizeReceiverChainCapture } from '../../utils/receiver-chain-captures.js';
import { classifyUntypedMethodReturn } from '../../utils/untyped-method-return.js';
import { unwrapTransparentReceiver, type ElementIndexEvidence } from '../../utils/call-analysis.js';
import {
  deriveDefaultExportHocName,
  isBlockedDefaultExportHoc,
  isBlockedPairCallbackRegistration,
  isDefaultExportHocFunctionNode,
} from '../../ts-js-hoc-utils.js';

type NamespaceAliases = Map<string, { values: Set<string>; types: Set<string> }>;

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

export function captureTsJsMethodReturn(
  node: SyntaxNode,
  grouped: Record<string, Capture>,
  documentedType?: string | null,
): void {
  const anchor = grouped['@declaration.method'];
  if (!anchor || grouped['@declaration.overload-signature']) return;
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

function collectNamespaceAliases(
  statement: SyntaxNode,
  clause: SyntaxNode,
  aliases: NamespaceAliases,
) {
  for (const { name, publicName, typeOnly } of localExportSpecifiers(statement, clause)) {
    const key = canonicalModuleExportName(publicName.text);
    if (key === null) continue;
    let entry = aliases.get(name);
    if (!entry) {
      entry = { values: new Set(), types: new Set() };
      aliases.set(name, entry);
    }
    (typeOnly ? entry.types : entry.values).add(key);
  }
}

/** Each ambient namespace block owns its export list, even when declarations merge. */
function namespaceExportEvidence(body: SyntaxNode, filePath: string) {
  const ambient = /\.d\.[cm]?ts$/i.test(filePath) || body.closest('ambient_declaration') !== null;
  const aliases: NamespaceAliases = new Map();
  if (!ambient) return { implicit: false, aliases };
  let implicit = true;
  for (const statement of body.namedChildren) {
    if (statement.type !== 'export_statement' || statement.childForFieldName('declaration'))
      continue;
    implicit = false;
    const clause = statement.namedChildren.find((child) => child.type === 'export_clause');
    if (clause && !statement.childForFieldName('source'))
      collectNamespaceAliases(statement, clause, aliases);
  }
  return { implicit, aliases };
}

function memberNameCaptureTag(grouped: CaptureMatch) {
  if (grouped['@declaration.method'] || grouped['@enum.member']) return '@declaration.name';
  if (grouped['@reference.call.member'] || grouped['@reference.literal-key'])
    return '@reference.name';
  if (grouped['@type-binding.return']) return '@type-binding.name';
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
  // Module and ambient declaration bodies contribute members to their owning namespace.
  const owner = block.parent?.type;
  if (owner === 'module' || owner === 'internal_module' || owner === 'ambient_declaration')
    return false;
  for (let i = 0; i < block.namedChildCount; i++) {
    const child = block.namedChild(i);
    if (child !== null && BLOCK_BINDING_CHILD_TYPES.has(child.type)) return true;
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

const TS_CALLABLE_CAPTURE_OPTIONS = {
  functionNodeTypes: new Set<string>(FUNCTION_NODE_TYPES),
  callNodeTypes: new Set(['call_expression']),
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
  identifierNodeTypes: new Set([
    'identifier',
    'property_identifier',
    'shorthand_property_identifier_pattern',
    'private_property_identifier',
  ]),
} as const;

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

/** Classify the access by the operation using its value. Grouping preserves a member reference. */
function classifyMemberAccess(
  grouped: Record<string, Capture>,
  nodes: Record<string, SyntaxNode>,
): boolean {
  let operand = nodes['@reference.read.member'];
  if (!operand) return true;
  let parent = operand.parent;
  while (parent?.type === 'parenthesized_expression') {
    operand = parent;
    parent = parent.parent;
  }
  // The TS grammar places await inside the callee of an explicit generic call.
  if (parent?.type === 'await_expression') {
    operand = parent;
    parent = parent.parent;
    if (parent?.type !== 'call_expression') return true;
  }
  if (!parent) return true;
  const target = MEMBER_TARGETS.get(parent.type);
  if (!target || parent.childForFieldName(target[0])?.id !== operand.id) return true;
  const tag = target[1];
  if (tag === null) return false;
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
 * grammar versions and as a keyword node in others (see `isStaticMember` in
 * `receiver-binding.ts`), so a `child.type === 'static'` test silently stops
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
 * parameter still declares Base. Keep the pattern's own facts, even when
 * resolving a named property type needs a later pass.
 * `sites` are the written names' ranges (`synthesizeTsLocalImports`).
 */
function dropOpaqueParameterWrites(out: CaptureMatch[], sites: ReadonlySet<string>): void {
  if (sites.size === 0) return;
  let kept = 0;
  for (const match of out) {
    const name = match['@type-binding.name'];
    const typeFactOnly =
      name !== undefined &&
      Object.keys(match).every(
        (tag) => tag.startsWith('@type-binding.') || tag.startsWith('@type.'),
      );
    if (!typeFactOnly || !sites.has(sourceRangeKey(name.range))) out[kept++] = match;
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
 * Is this type-binding anchored on a **`static`** class field?
 *
 * A static member belongs to the CLASS OBJECT; an instance field belongs to
 * instances. JavaScript and TypeScript keep the two in separate namespaces, so
 * one class may legally declare both under one name:
 *
 *     class Host {
 *       p = new Right();
 *       static p = new Wrong();      // legal — a different member
 *       hit() { return this.p.hit(); }   // `this.p` is Right
 *     }
 *
 * Both field patterns anchor their binding on the same CLASS scope with the
 * same `constructor-inferred` source, and `scope-extractor` breaks a
 * same-strength tie with `>=` — last match wins. So the static field silently
 * RETYPED the instance field of that name and `this.p.hit()` resolved to
 * `Wrong.hit`: not a missing edge but a wrong one, the failure mode
 * `scope-resolution/passes/compound-receiver.ts` exists to avoid. The scope
 * tree has one `typeBindings` map per scope with no static/instance split, so a
 * static field cannot be recorded separately — it is dropped instead.
 *
 * WHAT THAT COSTS, MEASURED rather than assumed (#2807 review, S7). An earlier
 * version of this comment called the cost "a missed edge beats a wrong one".
 * Only half of that is true, and the false half is the one that matters:
 *
 *   shape                       with the drop     without it
 *   --------------------------  ----------------  ----------------
 *   `this.p` (instance twin)    Right  ✓          Wrong  ✗
 *   `Host.p` (static twin)      Right  ✗ WRONG    Wrong  ✓
 *   `Host.q` (static, no twin)  — none, missed    Wrong  ✓
 *
 * For a class declaring BOTH twins the wrong edge does not disappear, it MOVES:
 * `Host.p` now reads the INSTANCE twin's binding, because that is what is left
 * in the map under that name. Only the no-twin case — the common static shape —
 * is a true missed edge, and its first hop no longer is: the field extractor
 * records the type the initializer constructs on the static Property NODE
 * (`initializerType`), and the class-level receiver route in
 * `receiver-bound-calls.ts` reads it there, so `Host.q.m()` resolves `Wrong.m`
 * without the binding ever entering the shared map. A longer chain off it
 * (`Host.q.m().n()`) still goes through the fold and is still missed.
 *
 * The trade is still the right one, since `this.p` is overwhelmingly the more
 * common access and a `Host.p` static chain is the cheaper place to be wrong.
 * It is recorded here as a wrong edge rather than described as a missing one so
 * that the next person weighing it is weighing the real thing. Closing it
 * properly needs a static/instance split that the shared receiver fold cannot
 * express today — `foldReceiverChain` in
 * `scope-resolution/passes/compound-receiver.ts` explicitly discards whether a
 * chain's base was a class reference or a value — so it is a separate change
 * with automatic parser-cache invalidation. Both shapes are pinned by rows in
 * `test/integration/resolvers/inferred-field-receiver-matrix.test.ts`
 * (`static-read-of-a-same-name-twin-picks-up-the-instance-type`,
 * `static-read-without-a-twin-types-from-its-initializer`), so the cost moves
 * visibly.
 *
 * Sibling of {@link isStaticMethodThis}, which drops the ASSIGNMENT form
 * (`this.x = new Y()` inside a static method). Together they cover both ways a
 * static member can reach the field-typing path. This is an emit-side filter
 * for the same reason that one is: `static` is an ANONYMOUS token on the
 * declaration node, and a tree-sitter pattern cannot negate one.
 *
 * Detection is the shared `hasKeyword` — matching on child TEXT, never
 * `child.type === 'static'`, because the token reaches the tree as an anonymous
 * token in some grammar versions and a keyword node in others (see
 * `isStaticMember` in `receiver-binding.ts`); a node-type test silently stops
 * firing on a grammar bump and every static field starts retyping its instance
 * twin again. Verified against both grammars in use here: `static` is an
 * anonymous direct child of the caller's field-definition node —
 * `public_field_definition` in TypeScript, `field_definition` in JavaScript —
 * ahead of the name. Each language passes its OWN node-type set rather than the
 * predicate holding both: a literal is only valid in the grammar of the file it
 * appears in, and `grammar-literal-validation` fails a dead one.
 *
 * One deliberate over-fire: `hasKeyword` skips the node's `name` FIELD, and the
 * JavaScript grammar names a field's name `property:`, not `name:` — so the
 * legal-but-rare JavaScript field literally called `static`
 * (`class C { static = new Right(); }`) reads as static and goes untyped. That
 * is a declined binding, the safe direction of the same trade.
 */
export function isStaticClassFieldBinding(
  anchorNode: SyntaxNode | undefined,
  fieldDefinitionTypes: ReadonlySet<string>,
): boolean {
  if (anchorNode === undefined) return false;
  if (!fieldDefinitionTypes.has(anchorNode.type)) return false;
  return hasKeyword(anchorNode, 'static');
}

/** A class field holding a function is declared by the `@declaration.method` match
 *  on that function; keeping the property match would define the member twice. */
export function isClosureField(property: SyntaxNode | undefined): boolean {
  if (property?.parent?.type !== 'class_body') return false;
  const value = property.childForFieldName('value')?.type;
  return value === 'arrow_function' || value === 'function_expression';
}

function propertyOwnerName(node: SyntaxNode): string | undefined {
  const value = propertyValueNode(node);
  return value?.type === 'identifier' ? canonicalTypeScriptName(value.text) : undefined;
}

function captureFreshObject(
  grouped: Record<string, Capture>,
  nodes: Record<string, SyntaxNode>,
): void {
  const declaration =
    (nodes['@declaration.variable'] ?? nodes['@declaration.const']) &&
    nodes['@declaration.name']?.parent?.parent;
  const kind = declaration?.firstChild?.type;
  if (kind === 'var')
    grouped['@declaration.var-owner'] = syntheticCapture(
      '@declaration.var-owner',
      nodes['@declaration.name'],
      '',
    );
  if (kind === 'const' || kind === 'let' || kind === 'var') {
    // A constructor can explicitly return an existing object. Only literal allocations
    // establish a new receiver on each evaluation, including under TS wrappers.
    const value = propertyValueNode(
      nodes['@declaration.name']?.parent?.childForFieldName('value') ?? undefined,
    );
    if (value?.type === 'object' || value?.type === 'array') {
      grouped['@declaration.fresh-object'] = syntheticCapture(
        '@declaration.fresh-object',
        value,
        kind,
      );
    }
  }
}

function captureAssignmentValue(
  grouped: Record<string, Capture>,
  assignment: SyntaxNode,
  right: SyntaxNode | null | undefined,
): string | null | undefined {
  const identifier = propertyValueNode(right ?? undefined);
  const valueName =
    identifier?.type === 'identifier' ? canonicalTypeScriptName(identifier.text) : undefined;
  if (right && identifier && valueName) {
    const value = syntheticCapture('@reference.value-ref', right, valueName);
    grouped['@reference.value-ref'] = value;
    grouped['@reference.name'] = syntheticCapture('@reference.name', identifier, valueName);
  } else {
    // Keep the RHS range for evaluation order. An opaque expression has no
    // referenced function name; the written property key is already separate.
    if (right)
      grouped['@reference.value-ref'] = syntheticCapture('@reference.value-ref', right, '');
    grouped['@reference.property-owner-clobber'] = syntheticCapture(
      '@reference.property-owner-clobber',
      assignment,
      'true',
    );
  }
  return valueName;
}

function previousPropertyStatement(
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
  const write = prior?.type === 'expression_statement' ? prior.firstNamedChild : null;
  if (
    write?.type === 'assignment_expression' &&
    write.childForFieldName('left')?.type === 'member_expression'
  )
    return write;
}

/** Only a direct invocation or the first declarator's initializer begins
 * immediately after its preceding statement. A nested call can run other code first. */
function precedingMemberWrite(
  call: SyntaxNode,
  previousStatements: Map<number, SyntaxNode | null>,
): SyntaxNode | null | undefined {
  const parent = call.parent;
  const statement =
    parent?.type === 'variable_declarator' &&
    parent.childForFieldName('value')?.id === call.id &&
    parent.parent?.firstNamedChild?.id === parent.id
      ? parent.parent
      : parent;
  if (
    !statement ||
    !['expression_statement', 'lexical_declaration', 'variable_declaration'].includes(
      statement.type,
    )
  )
    return;
  if (statement.parent?.type !== 'statement_block' && statement.parent?.type !== 'program') return;
  return previousMemberAssignment(statement, previousStatements)?.childForFieldName('right');
}

export function capturePropertyOwner(
  grouped: Record<string, Capture>,
  nodes: Record<string, SyntaxNode>,
  previousStatements: Map<number, SyntaxNode | null>,
  definiteBodies: Map<number, boolean>,
  propertyLoops: Map<number, PropertyLoopContext | null>,
  out: CaptureMatch[],
): void {
  captureFreshObject(grouped, nodes);
  capturePropertyReference(grouped, nodes, previousStatements, definiteBodies);
  synthesizePropertyAssignmentLoop(grouped, nodes, propertyLoops, out);
}

function capturePropertyReference(
  grouped: Record<string, Capture>,
  nodes: Record<string, SyntaxNode>,
  previousStatements: Map<number, SyntaxNode | null>,
  definiteBodies: Map<number, boolean>,
): void {
  const assignment = nodes['@reference.property-owner'];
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
  if (!assignment && !receiver) return;
  const owner = assignment ?? receiver;
  const name = propertyOwnerName(owner);
  grouped['@reference.property-owner'] = syntheticCapture(
    '@reference.property-owner',
    owner,
    name ?? '',
  );
  if (!assignment) return;
  const expression = assignment.parent?.parent;
  const right = expression?.childForFieldName('right');
  const valueName = captureAssignmentValue(grouped, assignment, right);
  const statement = expression?.parent;
  if (statement?.type !== 'expression_statement') return;
  if (!isDefinitePropertyBody(statement.parent, definiteBodies)) return;
  const left = previousMemberAssignment(statement, previousStatements)?.childForFieldName('left');
  const priorOwner = left?.childForFieldName('object');
  const consecutive =
    name &&
    (valueName || LITERAL_PROPERTY_VALUES.has(right?.type ?? '')) &&
    priorOwner &&
    propertyOwnerName(priorOwner) === name &&
    left?.childForFieldName('property')?.text === nodes['@reference.property-key'].text;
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
  let typeNode: SyntaxNode | undefined;
  if (node.type === 'as_expression') typeNode = codeChildren(node).at(-1);
  else if (node.type === 'type_assertion') {
    const typeArguments = node.namedChildren.find((c) => c?.type === 'type_arguments');
    typeNode = typeArguments ? codeChildren(typeArguments)[0] : undefined;
  } else return undefined;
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

export function emitTsScopeCaptures(
  sourceText: string,
  filePath: string,
  cachedTree?: unknown,
  sourceMeta?: { scriptLanguage?: string },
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

  const out: CaptureMatch[] = [];
  const propertyLoops = new Map<number, PropertyLoopContext | null>();
  const previousStatements = new Map<number, SyntaxNode | null>();
  const definiteBodies = new Map<number, boolean>();
  const rawMatches = getTsScopeQuery(grammarPath).matches(tree.rootNode);
  // Export evidence, read once per file (see `ts-js-export-marker.ts`).
  const exportEvidence = collectEsmExportEvidence(
    tree.rootNode,
    filePath,
    sourceText,
    fixedNodeModuleFormat(filePath),
  );
  const returnedDefault = sourceText.includes('default')
    ? defaultFactoryResult(tree.rootNode)
    : undefined;
  const returnedDefaultId = returnedDefault?.value.id;
  let defaultDeclaration: Record<string, Capture> | undefined;
  const namespaceExports = new Map<number, ReturnType<typeof namespaceExportEvidence>>();
  let awaitedCalls: Map<string, Capture> | undefined;
  let bracketReceivers: Map<string, string> | undefined;
  let callArguments: CallEvidence | undefined;
  let enumValues: EnumValues | undefined;
  let indexSignatures: IndexSignatures | undefined;
  const indexedInvocations: IndexedInvocations = { calls: {}, members: {} };
  const indexOperand = createTsIndexOperandClassifier(sourceMeta?.scriptLanguage);
  // The operand classified here is the stronger evidence: it is checked against the
  // container later. Where it says nothing, a provider that embeds this grammar may
  // still refuse the subscript.
  const indexEvidence: ElementIndexEvidence = (subscript) =>
    indexOperand?.(subscript) ?? isElementIndex?.(subscript);

  for (const m of rawMatches) {
    // Group captures by their tag name. Tree-sitter strips the leading
    // `@`; we put it back so the central extractor's prefix lookups
    // (`@scope.`, `@declaration.`, …) work.
    const grouped: Record<string, Capture> = {};
    const groupedNodes: Record<string, SyntaxNode> = {};
    for (const c of m.captures) {
      const tag = '@' + c.name;
      grouped[tag] = nodeToCapture(tag, c.node);
      groupedNodes[tag] = c.node;
    }
    if (Object.keys(grouped).length === 0 || !classifyMemberAccess(grouped, groupedNodes)) continue;
    indexSignatures = recordIndexSignature(groupedNodes, indexSignatures);
    recordIndexedInvocationMember(indexedInvocations, groupedNodes);
    if (isClosureField(groupedNodes['@declaration.property'])) continue;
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
    const nameTag = memberNameCaptureTag(grouped);
    const nameNode = nameTag && groupedNodes[nameTag];
    if (
      nameTag &&
      nameNode &&
      nameNode.type !== 'identifier' &&
      nameNode.type !== 'property_identifier' &&
      nameNode.type !== 'private_property_identifier'
    ) {
      const key = methodPropertyName(nameNode);
      if (key === undefined) continue;
      grouped[nameTag] = { ...grouped[nameTag], text: key };
      if (nameTag === '@type-binding.name') {
        // Same-named methods on different owners may return different types.
        grouped['@type.member-return'] = syntheticCapture('@type.member-return', nameNode, key);
      } else if (nameTag === '@reference.name' && grouped['@reference.call.member']) {
        bracketReceivers ??= new Map();
        bracketReceivers.set(
          callRangeKey(grouped['@reference.call.member'].range),
          callRangeKey(grouped['@reference.receiver'].range),
        );
      } else if (nameTag === '@declaration.name' && key.includes('.')) {
        // A dot inside the property key cannot be recovered by splitting its qualified name.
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

    // Decompose each `import_statement` / re-export `export_statement`
    // so `interpretTsImport` sees the kind/source/name/alias markers
    // it consumes. The raw query anchor carries only @import.statement.
    // Side-effect imports emit a non-binding marker so finalize can keep
    // the file-level dependency.
    if (grouped['@import.statement'] !== undefined) {
      const stmtCapture = grouped['@import.statement'];
      const stmtNode =
        findSelfOrAncestorOfTypes(groupedNodes['@import.statement'], [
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

    // A `statement_block` that IS a function body adds nothing: the enclosing
    // Function scope already provides that environment record, so emitting one
    // here just puts a redundant level inside EVERY function for every
    // scope-chain walk to step through. Measured on a 762-file TypeScript
    // corpus, keeping them cost ~6% of total analyze wall time; dropping them
    // keeps the block scopes that matter (if/else/for/while/try/bare blocks,
    // where `let`/`const` genuinely shadow) at no measurable cost.
    //
    // Semantically safe: nothing can be declared between a function and its
    // own body, so a binding in either resolves identically.
    if (grouped['@scope.block'] !== undefined) {
      const blockNode = groupedNodes['@scope.block'];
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
      if (arrowNode !== null && isBlockedDefaultExportHoc(arrowNode)) {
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

      // A `this.X = fn` declares a module symbol ONLY at the top level of a
      // CommonJS file, where `this` is `module.exports`. Inside a function it
      // is an instance member (a Method with an owner, no module binding), and
      // in ESM top-level `this` is undefined and exports nothing.
      if (arrowNode !== null && isUndeclarableThisMemberValue(arrowNode, tree.rootNode)) {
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

    if (fnDeclAnchor !== undefined) {
      const fnNode = findFunctionNode(
        tree.rootNode,
        fnDeclAnchor.range,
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
        const arity = computeTsArityMetadata(fnNode, !!grouped['@declaration.overload-signature']);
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
        captureTsJsMethodReturn(fnNode, grouped);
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
        const argList = callNode.childForFieldName('arguments');
        const args: SyntaxNode[] =
          argList === null
            ? []
            : argList.namedChildren.filter(
                (c): c is SyntaxNode => c !== null && c.type !== 'comment',
              );
        grouped['@reference.arity'] = syntheticCapture(
          '@reference.arity',
          callNode,
          String(args.length),
        );

        recordIndexedInvocation(indexedInvocations, callNode, grouped[callAnchor.name].range, args);
        const argTypes = args.map((arg) => inferArgType(arg));
        if (args.length && callNode.type === 'call_expression') {
          const evidence = args.map((arg) => argumentEvidence(arg, inferArgType));
          if (evidence.some((value) => value !== null)) {
            callArguments ??= {};
            callArguments[callRangeKey(grouped[callAnchor.name].range)] = evidence;
          }
        }
        grouped['@reference.parameter-types'] = syntheticCapture(
          '@reference.parameter-types',
          callNode,
          JSON.stringify(argTypes),
        );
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
      let publications = namespaceExports.get(body.id);
      if (!publications) {
        publications = namespaceExportEvidence(body, filePath);
        namespaceExports.set(body.id, publications);
      }
      const local = canonicalTypeScriptName(declaredName.text);
      const aliases = publications.aliases.get(local);
      const names = new Set(aliases?.values);
      if (statement.type === 'export_statement' || publications.implicit) names.add(local);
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

    // A receiver that is only a transparent wrapper around a bare name (`s!.run()`,
    // `(s).run()`) carries the wrapper in its text, so the text lookup finds no
    // binding named `s!`. The chain synthesizer mints nothing for a wrapper with no
    // chain steps, so hand the resolver the operand's text instead.
    const receiverNode = groupedNodes['@reference.receiver'];
    if (receiverNode !== undefined && receiverNode !== null) {
      const operand = unwrapTransparentReceiver(receiverNode);
      // `(x as Svc).run()` / `(<Svc>x).run()`: the cast names the receiver's type, so
      // hand the resolver the `(Svc) x` shape its cast peeler reads. Only a plain
      // type name is rewritten; any other target leaves the receiver text unchanged.
      const receiverText = castReceiverText(operand) ?? operand.text;
      if (receiverText !== receiverNode.text && grouped['@reference.receiver'] !== undefined) {
        grouped['@reference.receiver'] = syntheticCapture(
          '@reference.receiver',
          receiverNode,
          receiverText,
        );
      }
    }
    synthesizeReceiverChainCapture(
      grouped,
      groupedNodes['@reference.receiver'],
      methodPropertyName,
      indexEvidence,
    );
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
  synthesizeDestructuringBindings(tree.rootNode, out);
  synthesizeTsDestructuredParamBindings(tree.rootNode, out);
  synthesizeForOfMapTupleBindings(tree.rootNode, out);
  synthesizeTsInheritanceReferences(tree.rootNode, out);
  const callableFlows = synthesizeCallableFlowCaptures(tree.rootNode, TS_CALLABLE_CAPTURE_OPTIONS);
  if (awaitedCalls || bracketReceivers) {
    // Argument and invocation facts join the reference by its entire call range.
    for (const match of callableFlows) {
      const invoke = match['@callable-flow.invoke'];
      const callee = match['@callable-flow.callee'];
      // value[key]() invokes the property, never the binding used as its receiver.
      if (
        bracketReceivers &&
        invoke &&
        callee &&
        bracketReceivers.get(callRangeKey(invoke.range)) === callRangeKey(callee.range)
      )
        continue;
      const site = match['@callable-flow.argument'] ?? match['@callable-flow.invoke'];
      const call = site && awaitedCalls?.get(callRangeKey(site.range));
      out.push(call ? { ...match, [site.name]: { ...call, name: site.name } } : match);
    }
  } else {
    out.push(...callableFlows);
  }

  // CommonJS module-export declarations (#2723). Shared with the JavaScript
  // emitter: a `.ts` file in a CommonJS package uses the same forms, and
  // without this the default-export NODE was emitted with nothing declaring it
  // — the "found, zero callers" state this work exists to remove (#2729 F7).
  const localImports = synthesizeTsLocalImports(
    tree.rootNode,
    filePath,
    out,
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
  );
  if (returnedDefault && defaultDeclaration) {
    const { value } = returnedDefault;
    recordEsmDefault(exportEvidence, defaultDeclaration['@declaration.name']);
    defaultDeclaration['@declaration.is-exported'] = syntheticCapture(
      '@declaration.is-exported',
      value,
      'true',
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
  recordCommonJsModuleKind(
    tree.rootNode,
    filePath,
    sourceText,
    out,
    callArguments,
    enumValues,
    indexSignatures,
  );
  recordIndexedInvocationFacts(filePath, indexedInvocations);
  recordParamAccessGuards(tree.rootNode, filePath, out);
  synthesizeCjsModuleExports(tree.rootNode, filePath, out, localImports);

  recordConditionalEsmExports(filePath, exportEvidence?.conditionalEsmExports, out);
  const declaredCastSites = synthesizeWrappedConstructorBindings(tree.rootNode, out);
  dropOpaqueParameterWrites(out, localImports.opaqueParameterWrites);
  markParameterRedeclarations(out, localImports.parameterRedeclarations);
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
    if (node.type === 'class' && !anonymousDefaultClassKeyword(node)) continue;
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

/** Emit one `@reference.inherits` match for a TS heritage base, normalizing
 *  the lookup name to its bare simple identifier. No-ops on null / non-type
 *  nodes or when the bare name can't be derived. */
function emitTsInheritanceBase(
  base: SyntaxNode | null,
  out: CaptureMatch[],
  purpose: 'value' | 'type',
): void {
  if (base === null) return;
  const nameNode = terminalTsTypeNameNode(base);
  if (nameNode === null) return;
  const namedBase = base.type === 'generic_type' ? base.childForFieldName('name') : base;
  const qualified = namedBase && qualifiedHeritageName(namedBase);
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

function qualifiedHeritageName(node: SyntaxNode): string | undefined {
  if (node.type !== 'member_expression' && node.type !== 'nested_type_identifier') return undefined;
  const parts: string[] = [];
  let current: SyntaxNode | null = node;
  while (current?.type === 'member_expression' || current?.type === 'nested_type_identifier') {
    const member = current.childForFieldName('property') ?? current.childForFieldName('name');
    if (!member || !['type_identifier', 'property_identifier', 'identifier'].includes(member.type))
      return undefined;
    parts.push(canonicalTypeScriptName(member.text));
    current = current.childForFieldName('object') ?? current.childForFieldName('module');
  }
  if (!current || !['identifier', 'type_identifier'].includes(current.type)) return undefined;
  parts.push(canonicalTypeScriptName(current.text));
  parts.reverse();
  return parts.join('.');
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
 * Only fires when the RHS is a bare identifier — more complex RHS
 * shapes (call_expression, member_expression) resolve via the normal
 * type-alias + chain-follow paths on the RHS first, then the field
 * walk catches the destructured identifier on a second fixpoint pass.
 * Left as a follow-up optimization.
 */
function synthesizeDestructuringBindings(root: SyntaxNode, out: CaptureMatch[]): void {
  for (const node of relevantNodesRightFirst(root, ['variable_declarator'])) {
    if (node.type !== 'variable_declarator') continue;
    const nameNode = node.childForFieldName('name');
    const valueNode = node.childForFieldName('value');
    if (nameNode === null || valueNode === null) continue;
    if (nameNode.type !== 'object_pattern') continue;
    if (valueNode.type !== 'identifier') continue;
    const rhsName = valueNode.text;
    for (const fieldNode of nameNode.namedChildren) {
      if (fieldNode === null) continue;
      if (fieldNode.type === 'shorthand_property_identifier_pattern') {
        // `const { address } = user`
        const localName = fieldNode.text;
        out.push({
          '@type-binding.name': syntheticCapture('@type-binding.name', fieldNode, localName),
          '@type-binding.type': syntheticCapture(
            '@type-binding.type',
            fieldNode,
            `${rhsName}.${localName}`,
          ),
          '@type-binding.destructured': syntheticCapture(
            '@type-binding.destructured',
            fieldNode,
            fieldNode.text,
          ),
        });
      } else if (fieldNode.type === 'pair_pattern') {
        // `const { address: addr } = user`
        const key = fieldNode.childForFieldName('key');
        const value = fieldNode.childForFieldName('value');
        if (key === null || value === null) continue;
        if (value.type !== 'identifier') continue;
        const fieldName = key.text;
        const localName = value.text;
        out.push({
          '@type-binding.name': syntheticCapture('@type-binding.name', value, localName),
          '@type-binding.type': syntheticCapture(
            '@type-binding.type',
            fieldNode,
            `${rhsName}.${fieldName}`,
          ),
          '@type-binding.destructured': syntheticCapture(
            '@type-binding.destructured',
            fieldNode,
            fieldNode.text,
          ),
        });
      }
    }
  }
}

/** Expression wrappers peeled to reach the `new` expression of an initializer. */
const CONSTRUCTOR_WRAPPER_TYPES: ReadonlySet<string> = new Set([
  'parenthesized_expression',
  'satisfies_expression',
  'as_expression',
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
 * Parentheses, `satisfies` and `!` never change the value's type. An `as`
 * does, so the stack is given the same two bindings the query gives an
 * unwrapped `new X() as T`: the constructor (`constructor-inferred`) and,
 * for the outermost `as`, its target (`@type-binding.assertion`, which
 * outranks it). interpretTsTypeBinding drops a non-discriminating target
 * (`any`, `unknown`), so `(new X() as any)` still binds X while
 * `(new X() as Y)` binds Y. A query pattern matches one fixed nesting depth,
 * so arbitrary stacks are walked here.
 *
 * The matches are merged into `out` in source order rather than appended:
 * equal-strength bindings for one name resolve last-wins, so an appended
 * `let x = (new A())` would override a later `x = new B()`.
 */
function synthesizeWrappedConstructorBindings(root: SyntaxNode, out: CaptureMatch[]): Set<string> {
  const additions: CaptureMatch[] = [];
  const wrappedNames = new Set<string>();
  const declaredCastSites = new Set<string>();
  for (const node of root.descendantsOfType('variable_declarator')) {
    const nameNode = node.childForFieldName('name');
    const wrapped = nameNode?.type === 'identifier' ? peelConstructorWrappers(node) : null;
    if (nameNode === null || wrapped === null) continue;
    wrappedNames.add(canonicalTypeScriptName(nameNode.text));
    const { stack, constructorNode, outermostAs } = wrapped;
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
    // A directly `as`-valued declarator already gets its assertion from the query.
    const target = stack[0] === 'as_expression' ? null : assertionTarget(outermostAs);
    if (target !== null) {
      additions.push(typeBindingMatch(node, nameNode, target, '@type-binding.assertion'));
    }
    if (outermostAs && node.childForFieldName('type')) {
      declaredCastSites.add(sourceRangeKey(nodeToCapture('@type-binding.name', nameNode).range));
    }
  }
  mergeWrappedBindings(out, additions, wrappedNames);
  return declaredCastSites;
}

/** Distinguish a written variable type from an equally strong cast on its initializer. */
function preferDeclaredTypesInConstructorCasts(
  matches: CaptureMatch[],
  sites: ReadonlySet<string>,
): CaptureMatch[] {
  if (sites.size === 0) return matches;
  const informative = new Set<string>();
  for (const match of matches) {
    const name = match['@type-binding.name'];
    if (!name || !match['@type-binding.annotation']) continue;
    const site = sourceRangeKey(name.range);
    if (sites.has(site) && interpretTsTypeBinding(match)) informative.add(site);
  }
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

/** Peel the declarator's value down to a wrapped `new X()`; null otherwise. */
function peelConstructorWrappers(declarator: SyntaxNode): WrappedConstructor | null {
  let value = declarator.childForFieldName('value');
  const stack: string[] = [];
  let outermostAs: SyntaxNode | null = null;
  while (value !== null && CONSTRUCTOR_WRAPPER_TYPES.has(value.type)) {
    stack.push(value.type);
    if (value.type === 'as_expression') outermostAs ??= value;
    value = value.namedChildren.find((child) => !child.isExtra) ?? null;
  }
  if (stack.length === 0 || value?.type !== 'new_expression') return null;
  const constructorNode = value.childForFieldName('constructor');
  if (!constructorNode) return null;
  const typeName =
    constructorNode.type === 'identifier'
      ? constructorNode.text
      : qualifiedHeritageName(constructorNode);
  return typeName ? { stack, constructorNode, typeName, outermostAs } : null;
}

/** The target type of `asNode` when the query's assertion patterns accept it. */
function assertionTarget(asNode: SyntaxNode | null): SyntaxNode | null {
  if (asNode === null) return null;
  let target = asNode.lastNamedChild;
  if (target?.isExtra) {
    // A previous-sibling lookup scans from the start of the parent in Tree-sitter.
    const children = asNode.namedChildren;
    let i = children.length - 1;
    while (i >= 0 && children[i].isExtra) i--;
    target = children[i] ?? null;
  }
  return target && ASSERTION_TARGET_TYPES.has(target.type) ? target : null;
}

function typeBindingMatch(
  declarator: SyntaxNode,
  nameNode: SyntaxNode,
  typeNode: SyntaxNode,
  anchor: '@type-binding.constructor' | '@type-binding.assertion',
  typeText = typeNode.text,
): CaptureMatch {
  return {
    '@type-binding.name': syntheticCapture('@type-binding.name', nameNode, nameNode.text),
    '@type-binding.type': syntheticCapture('@type-binding.type', typeNode, typeText),
    [anchor]: syntheticCapture(anchor, declarator, declarator.text),
  };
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
    const right = node.childForFieldName('right');
    if (left?.type !== 'array_pattern' || right?.type !== 'identifier') continue;
    const rhs = right.text;
    const prefix = node.children.some((child) => child.type === 'await')
      ? '__ASYNC_MAP_TUPLE_'
      : '__MAP_TUPLE_';
    let slot = 0;
    // Top-level separators mark slots even when a slot has no simple binding.
    for (const child of left.children) {
      if (child.type === ',') {
        slot++;
        continue;
      }
      if (child.type !== 'identifier') continue;
      const localName = child.text;
      out.push({
        '@type-binding.name': syntheticCapture('@type-binding.name', child, localName),
        '@type-binding.type': syntheticCapture(
          '@type-binding.type',
          child,
          `${prefix}${slot}__:${rhs}`,
        ),
        '@type-binding.map-tuple-entry': syntheticCapture(
          '@type-binding.map-tuple-entry',
          child,
          String(slot),
        ),
      });
    }
  }
}

/** Infer a TypeScript argument expression's static type from literal
 *  shapes. Returns `''` when the arg has no statically-derivable type
 *  (identifiers, member accesses, etc.) — consumers treat unknown as
 *  any-match during overload narrowing. */
function inferArgType(argNode: SyntaxNode): string {
  switch (argNode.type) {
    case 'number':
      return argNode.text.endsWith('n') ? 'bigint' : 'number';
    case 'unary_expression': {
      const number = signedNumericLiteral(argNode);
      if (number === undefined) return '';
      return number.endsWith('n') ? 'bigint' : 'number';
    }
    case 'string':
    case 'template_string':
      return 'string';
    case 'true':
    case 'false':
      return 'boolean';
    case 'null':
      return 'null';
    case 'undefined':
      return 'undefined';
    case 'array':
      return 'Array';
    case 'object':
      return 'object';
    case 'regex':
      return 'RegExp';
    case 'new_expression': {
      const ctor = argNode.childForFieldName('constructor');
      return ctor?.text ?? '';
    }
    default:
      return '';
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
