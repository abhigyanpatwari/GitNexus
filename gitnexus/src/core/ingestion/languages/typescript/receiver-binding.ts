/**
 * Synthesize `@type-binding.this` captures for TypeScript instance-like
 * methods.
 *
 * Tree-sitter can't cleanly express "the implicit `this` receiver of a
 * non-static member of a class / interface / abstract class" via a
 * static `.scm` pattern, so we walk up the AST in code — mirrors
 * Python's `self` / `cls` and C#'s `this` / `base` synthesis.
 *
 * Scope coverage:
 *
 *   - Methods and function expressions on an object literal initialized
 *     directly by a named variable bind to that value.
 *   - `method_definition` inside `class_declaration`,
 *     `abstract_class_declaration`, or `class_expression` → synthesize
 *     `this` → enclosing class name.
 *   - `method_signature` / `abstract_method_signature` inside
 *     `interface_declaration` or `abstract_class_declaration` →
 *     synthesize `this` → enclosing type's name (so interface method
 *     bodies' `this.x` chains resolve via the interface's field
 *     annotations).
 *   - `arrow_function` that initializes an instance field — `m = () => {}` —
 *     synthesize `this` → enclosing class name. These capture `this`
 *     lexically; without synthesis, their body's `this.foo` wouldn't
 *     resolve.
 *   - A written `this` parameter or JavaScript @this annotation takes
 *     precedence over the class, field or object-literal receiver.
 *
 * Not synthesized (intentionally):
 *
 *   - Unannotated `static` methods and static field arrows. `this` in a static context
 *     refers to the class constructor, not an instance; we leave the
 *     binding empty and let chain resolution fall through to the
 *     class's static members lookup.
 *   - Unannotated `function_declaration` / `function_expression` at
 *     module level or in a non-class context. No enclosing type, no
 *     `this` semantics.
 *   - Arrow functions nested inside a method body. The scope-chain
 *     walk in `tsReceiverBinding` finds the outer method's `this`
 *     naturally, matching TS's lexical-this rule for arrow functions.
 *
 * Each synthesized match emits the anchor captures needed by
 * `interpretTsTypeBinding`:
 *
 *   `@type-binding.this`  (source discriminator — interpret maps to 'self')
 *   `@type-binding.name`  (the literal `'this'`)
 *   `@type-binding.type`  (the enclosing type's name)
 */

import { soleBindingDefinition } from 'gitnexus-shared/scope-resolution/name-claims.js';
import {
  type Capture,
  type CaptureMatch,
  type NameClaimResult,
  type ReferenceSite,
  type SymbolDefinition,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { findClassBindingInScope, lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import { publishedImportMember } from '../../scope-resolution/scope/published-namespace-member.js';
import {
  decodeReceiverChain,
  type DecodedReceiverChain,
} from '../../utils/receiver-chain-codec.js';
import type { ReceiverFacts } from './awaited.js';
import { qualifiedHeritageName } from './identifiers.js';
import { projectionDeclarations } from './projection-declarations.js';
import { CALL_TARGET_TYPES } from '../../model/symbol-table.js';
import { classExpressionBinding } from '../../class-extractors/configs/typescript-javascript.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import {
  nodeToCapture,
  sourceRangeKey,
  syntheticCapture,
  type SyntaxNode,
} from '../../utils/ast-helpers.js';
import {
  callableFieldSignature,
  enclosingCallableField,
  initializerParent,
  hasMethodModifier,
  isCallableFieldDefinition,
  isClassField,
  isStaticField,
} from './callable-fields.js';

/** Node types that define a TypeScript "type with instance members". */
const TYPE_DECL_NODE_TYPES = new Set([
  'class_declaration',
  'abstract_class_declaration',
  'class',
  'interface_declaration',
]);

/** Scope function nodes that could be a class method body. */
const CLASS_MEMBER_FUNCTION_TYPES = new Set([
  'method_definition',
  'method_signature',
  'abstract_method_signature',
]);

/**
 * Produce zero or one `CaptureMatch` synthesizing `this` for `fnNode`.
 *
 *   - `null` — function has no synthetic `this` (free / static /
 *     not-in-class / no name on enclosing type).
 *   - Declared receivers anchor on the parameter list so default arguments
 *     can use `this`. Inferred receivers anchor on the body. Each falls
 *     back to the function node when its preferred anchor is absent.
 *
 * The caller is responsible for passing a `fnNode` whose type is one
 * of the scope function nodes the scope query emits.
 */
export function synthesizeTsReceiverBinding(
  fnNode: SyntaxNode,
  jsDocThis?: string | null,
): CaptureMatch | null {
  if (fnNode.type !== 'arrow_function') {
    // A null annotation blocks implicit receiver inference.
    const declared = jsDocThis === null ? null : (jsDocThis ?? thisParameter(fnNode));
    if (declared !== undefined) {
      if (!hasDeclaredReceiverOwner(fnNode)) return null;
      return buildDeclaredThisBinding(fnNode, declared, jsDocThis !== undefined);
    }
  }
  // Object-literal method: `this` is the literal, which a variable declarator
  // names — type it under that name so `this.m()` resolves to `m` on the same
  // literal instead of falling through to field-based dispatch.
  const literalName = objectLiteralOwnerName(fnNode);
  if (literalName !== null) {
    const anchor = fnNode.childForFieldName('body') ?? fnNode;
    return buildThisBinding(anchor, literalName, true);
  }

  return classReceiverBinding(fnNode);
}

function classReceiverBinding(fnNode: SyntaxNode): CaptureMatch | null {
  const member = CLASS_MEMBER_FUNCTION_TYPES.has(fnNode.type)
    ? fnNode
    : enclosingCallableField(fnNode);
  if (!member) return null;
  const field = isClassField(member);
  if (field && fnNode.type !== 'arrow_function') {
    const receiver = fieldThisType(member, fnNode);
    if (receiver === null) return null;
    if (receiver) return buildDeclaredThisBinding(fnNode, receiver);
  }
  if (field ? isStaticField(member) : hasMethodModifier(member, 'static')) return null;

  // Find enclosing type declaration. Walking past function-like
  // boundaries is fine — nested local functions inside a method can
  // still reference outer `this` through the lexical chain, but we
  // only synthesize on the immediate function body. The resolver's
  // scope-chain walk reaches ancestor synthesized bindings for nested
  // arrow functions.
  const enclosingType = findEnclosingType(member);
  if (enclosingType === null) return null;

  const typeName = getTypeDeclName(enclosingType);
  if (typeName === null) return null;

  // Anchor the synthetic capture on the function body so the binding
  // lands in the method's scope, not its parent type scope. Method
  // signatures in interfaces / abstract classes have no body — use
  // the method node itself as the anchor; scope-extractor attaches
  // it to the function scope created by the `@scope.function`
  // anchor at the same range.
  const anchorNode = fnNode.childForFieldName('body') ?? fnNode;
  const boundValue = enclosingType.type === 'class' && !enclosingType.childForFieldName('name');
  // An anonymous class has no declared type name. Use its immutable
  // initializer only for an actual receiver, including a nested arrow.
  if (boundValue && !anchorNode.descendantsOfType('this').length) return null;
  const binding = buildThisBinding(anchorNode, typeName, boundValue);
  return implicitClassReceiver(fnNode, enclosingType, binding);
}

const unicodeEscape = String.raw`\u`;

// resolveDeclaredReceivers in local-loaders.ts uses this marker to set
// @type.lookup-scope when a type parameter or body declaration hides the class.
function implicitClassReceiver(
  fn: SyntaxNode,
  owner: SyntaxNode,
  binding: Record<string, Capture>,
) {
  if (fn.type !== 'method_definition' || !owner.type.endsWith('class_declaration')) return binding;
  const body = binding['@type-binding.this'].text;
  if (!body.includes('this')) return binding;
  const generic =
    fn.childForFieldName('type_parameters') || owner.childForFieldName('type_parameters');
  const name = binding['@type-binding.type'].text;
  if (
    generic ||
    body.includes(name) ||
    body.includes(unicodeEscape) ||
    name.includes(unicodeEscape)
  ) {
    binding['@type.class-this'] = syntheticCapture('@type.class-this', fn, generic ? 'this' : name);
  }
  return binding;
}

/**
 * Name of the variable an object-literal method's `this` denotes, or `null`.
 *
 * Only `const o = { m() {} }` and `const o = { m: function () {} }` qualify —
 * the literal must be the direct initializer of an identifier declarator.
 * Arrows are excluded: they inherit `this` lexically instead of binding it.
 */
function objectLiteralOwnerName(fnNode: SyntaxNode): string | null {
  let obj: SyntaxNode | null = null;
  if (fnNode.type === 'method_definition') {
    obj = fnNode.parent;
  } else if (fnNode.type === 'function_expression') {
    const pair = fnNode.parent;
    if (pair?.type !== 'pair') return null;
    const value = pair.childForFieldName('value');
    if (value === null || value.startIndex !== fnNode.startIndex) return null;
    obj = pair.parent;
  }
  if (obj?.type !== 'object') return null;
  const declarator = obj.parent;
  if (declarator?.type !== 'variable_declarator') return null;
  const init = declarator.childForFieldName('value');
  if (init === null || init.startIndex !== obj.startIndex) return null;
  const name = declarator.childForFieldName('name');
  return name?.type === 'identifier' ? name.text : null;
}

/**
 * Start at the method that introduced `this`, even for a call in a nested
 * arrow. The object's own bindings survive shadowing of its variable name.
 * A function-expression property can have both Property and Function
 * entries. A stored reference alone still needs property dispatch.
 */
export const resolveLiteralReceiverMember: ScopeResolver['resolveDeclaredReceiverMember'] = (
  receiver,
  memberName,
  site,
  scopes,
) => {
  if (site.kind !== 'call' || receiver.source !== 'self') return;
  if (receiver.lookupPurpose !== 'value') {
    if (receiver.rawName === 'unknown') return { kind: 'unknown', candidateIds: [] };
    return;
  }
  const ownerId = scopes.scopeTree.getScope(receiver.declaredAtScope)?.parent;
  if (!ownerId) return;
  const owner = scopes.scopeTree.getScope(ownerId);
  if (owner?.kind !== 'Object') return;
  const members = owner.bindings
    .get(memberName)
    ?.filter(({ def }) => CALL_TARGET_TYPES.has(def.type));
  if (!members?.length) return;
  if (members.length > 1) {
    return { kind: 'ambiguous', candidateIds: members.map(({ def }) => def.nodeId) };
  }
  return { kind: 'resolved', definition: members[0].def };
};

/** A bare callback or a function used as a call receiver has no declared owner.
 * Its body may otherwise publish a call from the enclosing method (#2701). */
function hasDeclaredReceiverOwner(fn: SyntaxNode): boolean {
  if (fn.type !== 'function_expression' && fn.type !== 'generator_function') return true;
  if (fn.childForFieldName('name')) return true;
  const parent = initializerParent(fn);
  return (
    parent !== null &&
    (isClassField(parent) ||
      parent.type === 'variable_declarator' ||
      parent.type === 'pair' ||
      parent.type === 'export_statement' ||
      parent.type === 'assignment_expression')
  );
}

/** A static method keeps its home object for super, even if the explicit
 * receiver is ambiguous. Only a reference to the enclosing constructor
 * itself can use the implicit static receiver. */
function buildDeclaredThisBinding(
  fn: SyntaxNode,
  declared: string | null,
  documented = false,
): CaptureMatch | null {
  const isStatic = fn.type === 'method_definition' && hasMethodModifier(fn, 'static');
  const polymorphic = !documented && declared === 'this';
  if (polymorphic) {
    const owner = findEnclosingType(fn);
    declared = owner && getTypeDeclName(owner);
  }
  if (
    !documented &&
    isStatic &&
    declared?.startsWith('typeof ') &&
    declared.slice(7) === fn.parent?.parent?.childForFieldName('name')?.text
  )
    return null;
  // A constrained overload cannot become an unconstrained signature just
  // because its explicit receiver is too complex to represent.
  if (declared === null && !isStatic && fn.type !== 'method_signature') return null;
  const name = declared ?? 'unknown';
  const anchor = fn.childForFieldName('parameters') ?? fn;
  return {
    ...buildThisBinding(anchor, name, name.startsWith('typeof ')),
    '@type.declared-this': syntheticCapture('@type.declared-this', fn, polymorphic ? 'this' : name),
  };
}

// Class type arguments specialize instances, leaving static members on the constructor.
function constructorReceiver(value: SyntaxNode | null) {
  if (value?.type === 'instantiation_expression') value = value.childForFieldName('function');
  if (!value) return null;
  const name = value.type === 'identifier' ? value.text : qualifiedHeritageName(value);
  return name ? 'typeof ' + name : null;
}

/** Unsupported receiver types block implicit binding. */
function thisParameter(fn: SyntaxNode): string | null | undefined {
  let first = fn.childForFieldName('parameters')?.firstNamedChild;
  while (first?.isExtra) first = first.nextNamedSibling;
  if (first?.childForFieldName('pattern')?.type !== 'this') return;
  const type = first.childForFieldName('type')?.lastNamedChild;
  if (type?.type === 'type_query') return constructorReceiver(type.lastNamedChild);
  if (type?.type === 'nested_type_identifier') return qualifiedHeritageName(type) ?? null;
  if (type?.type === 'this_type' && CLASS_MEMBER_FUNCTION_TYPES.has(fn.type)) return 'this';
  if (type?.type === 'generic_type' && CLASS_MEMBER_FUNCTION_TYPES.has(fn.type)) {
    const owner = findEnclosingType(fn);
    const name = owner && getTypeDeclName(owner);
    if (type.childForFieldName('name')?.text === name) return name;
  }
  return type?.type === 'type_identifier' ? type.text : null;
}

const prototypeWrites = new WeakMap<
  ScopeResolutionIndexes['scopeTree'],
  Map<string | null, Map<string, ReferenceSite | null>>
>();

/** Class.prototype selects the instance side. An object with a field named
 * prototype, a type-only import or an out-of-scope class supplies no such evidence. */
function prototypeClass(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  chain: DecodedReceiverChain | undefined,
) {
  if (!chain || chain.truncated) return;
  const last = chain.steps.at(-1);
  if (last?.kind !== 'field' || last.name !== 'prototype') return;
  const { baseReceiverName: base, steps } = chain;
  const lookup = { purpose: 'value' as const, position: site.atRange };
  if (steps.length === 1) {
    const { bindings } = lookupNameClaim(site.inScope, base, indexes, lookup);
    const owner = soleBindingDefinition(bindings);
    return owner?.type === 'Class' ? owner : undefined;
  }
  let name = base;
  for (const step of steps.slice(0, -1)) {
    if (step.kind !== 'field') return;
    name += '.' + step.name;
  }
  const owner = findClassBindingInScope(site.inScope, name, indexes, undefined, {
    ...lookup,
    uniqueQualifiedNameFallback: false,
  });
  if (owner?.type === 'Class') return owner;
}

type PrototypeOrigin = (claim: NameClaimResult) => NameClaimResult | undefined;

/** Constructors installed by this file's provider are already checked locally.
 * Class methods and imported constructors can also change through an alias. */
function externalInstallation(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  origin: PrototypeOrigin,
  chain?: DecodedReceiverChain,
) {
  if (chain?.truncated) return;
  const last = chain?.steps.at(-1);
  const member = last?.kind === 'field' && last.name === 'prototype';
  if (!member && site.name !== 'prototype') return;
  const base = chain?.baseReceiverName ?? site.explicitReceiver?.name;
  const depth = (chain?.steps.length ?? 0) - (member ? 1 : 0);
  if (!base || depth > 1) return;
  const claim = origin(
    lookupNameClaim(site.inScope, base, indexes, {
      purpose: 'value',
      position: site.atRange,
    }),
  );
  if (!claim) return;
  const field = depth === 1 && chain?.steps[0];
  if (field && field.kind !== 'field') return;
  const def = field
    ? publishedImportMember(claim, field.name, indexes, 'value')
    : soleBindingDefinition(claim.bindings);
  if (
    def?.type === 'Class' ||
    (def?.type === 'Function' &&
      def.filePath !== indexes.scopeTree.getScope(site.inScope)?.filePath)
  )
    return { def, key: member ? site.name : null };
}

export function recordPrototypeWrite(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  origin: PrototypeOrigin,
  escape?: NonNullable<ReceiverFacts['prototypeEscapes']>[string],
) {
  const chain = decodeReceiverChain(site.receiverChain);
  const external = externalInstallation(site, indexes, origin, chain);
  const owner =
    external?.def ?? (site.kind === 'write' ? prototypeClass(site, indexes, chain) : undefined);
  if (!owner) return;
  const writes =
    prototypeWrites.get(indexes.scopeTree) ??
    new Map<string | null, Map<string, ReferenceSite | null>>();
  prototypeWrites.set(indexes.scopeTree, writes);
  const id = owner.nodeId;
  function record(name: string | null) {
    const owners = writes.get(name) ?? new Map<string, ReferenceSite | null>();
    writes.set(name, owners);
    const previous = owners.get(id);
    if (previous === undefined) owners.set(id, site);
    else if (previous?.inScope !== site.inScope) owners.set(id, null);
  }
  if (
    escape &&
    escape !== true &&
    lookupNameClaim(site.inScope, escape.receiver, indexes, {
      purpose: 'value',
      position: site.atRange,
    }).status === 'absent'
  ) {
    for (const key of escape.keys) record(key);
  } else record(external ? external.key : site.name);
}

export function hasPrototypeWrite(indexes: ScopeResolutionIndexes, name: string) {
  const writes = prototypeWrites.get(indexes.scopeTree);
  return writes && (writes.has(name) || writes.has(null));
}

/** Only methods on a nearer prototype can hide a replacement. Preserve
 * immediate module calls that finish before the first write. A deferred
 * call in an earlier declaration may still run after that write. */
export function unchangedPrototypePrefix(
  owner: SymbolDefinition,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  const writes = prototypeWrites.get(indexes.scopeTree);
  if (!writes || owner.type !== 'Class' || site.kind !== 'call' || site.name.startsWith('#'))
    return;
  const keys = writes.get(site.name);
  const all = writes.get(null);
  if (!keys && !all) return;
  function applies(write: ReferenceSite | null | undefined) {
    if (write === undefined) return false;
    if (
      !write ||
      site.inScope !== write.inScope ||
      indexes.scopeTree.getScope(site.inScope)?.kind !== 'Module'
    )
      return true;
    const { endLine, endCol } = site.atRange;
    const { startLine, startCol } = write.atRange;
    return endLine > startLine || (endLine === startLine && endCol > startCol);
  }
  const path = [owner.nodeId, ...indexes.methodDispatch.mroFor(owner.nodeId)];
  const replaced = path.findIndex((id) => applies(keys?.get(id)) || applies(all?.get(id)));
  if (replaced >= 0) return path.slice(0, replaced);
}

export function prototypeOwner(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  methodOwner: (
    path: readonly string[],
    name: string,
    indexes: ScopeResolutionIndexes,
  ) => SymbolDefinition | undefined,
  chain = decodeReceiverChain(site.receiverChain),
) {
  if (site.kind !== 'call' || site.name.startsWith('#') || site.name === 'constructor') return;
  let def = prototypeClass(site, indexes, chain);
  if (!def) return;
  const nearer = unchangedPrototypePrefix(def, site, indexes);
  if (nearer) {
    def = methodOwner(nearer, site.name, indexes);
    if (!def) return;
  }
  return { def, declaredSpelling: def.qualifiedName };
}

/** Only the existing direct TypeScript instance-field case may fall back to
 * the enclosing class (undefined). A null result leaves the receiver unknown. */
function fieldThisType(field: SyntaxNode, fn: SyntaxNode): string | null | undefined {
  const signature = callableFieldSignature(field, fn);
  if (signature && signature.id !== fn.id) return thisParameter(signature) ?? null;
  if (signature && fn.type === 'function_expression' && fn.parent?.id === field.id) return;
  return null;
}

/**
 * Nodes that REBIND `this`, so the walk for an enclosing type must stop at them.
 *
 * Without these the walk ran to the top of the file and happily synthesized a binding
 * from a type that does not own the member. An object-literal method nested in a class
 * bound `this` to the CLASS:
 *
 *     class A { outer() { const o = { inner() { return this.x; } }; return o; } }
 *
 * `this` inside `o.inner` is `o`, never `A` — so every `this.…` in such a method
 * resolved against the wrong type. Only the module-level object literal escaped, because
 * there was no enclosing class to reach.
 *
 * An arrow is deliberately absent: it inherits `this` lexically, so the walk SHOULD pass
 * through it (that is what makes a class-field arrow `m = () => this.x` resolve).
 */
export const THIS_REBINDING_BOUNDARY_TYPES: ReadonlySet<string> = new Set([
  'object', // object literal — `this` is the literal, not any enclosing type
  'function_declaration',
  'function_expression',
  'generator_function',
  'generator_function_declaration',
  'class_static_block',
]);

function findEnclosingType(node: SyntaxNode): SyntaxNode | null {
  let cur: SyntaxNode | null = node.parent;
  while (cur !== null) {
    // Boundary before the type check: a rebinding node between the member and a type
    // means the type does not own this `this`.
    if (THIS_REBINDING_BOUNDARY_TYPES.has(cur.type)) return null;
    if (TYPE_DECL_NODE_TYPES.has(cur.type)) return cur;
    cur = cur.parent;
  }
  return null;
}

/** Unbound anonymous classes do not borrow an enclosing receiver. */
function getTypeDeclName(typeNode: SyntaxNode): string | null {
  return typeNode.childForFieldName('name')?.text ?? classExpressionBinding(typeNode)?.text ?? null;
}

// A field initializer runs with the instance as this. Bare calls still
// resolve in the outer lexical environment, outside the class namespace.
export function instanceFieldReceiver(field: SyntaxNode, value: SyntaxNode, earlier: Set<number>) {
  // A deferred body does not touch the receiver during initialization.
  // An earlier eager use could already have changed a method.
  if (value.type === 'arrow_function' || value.type === 'function_expression') return;
  const owner = field.parent?.parent;
  if (!owner || earlier.has(owner.id)) return;
  const body = value.text;
  if (!body.includes('this') && !body.includes('super')) return;
  const uses = value.descendantsOfType(['this', 'super']);
  if (!uses.length) return;
  earlier.add(owner.id);
  if (value.type !== 'call_expression' || uses.length !== 1 || uses[0].type !== 'this') return;
  const name = getTypeDeclName(owner);
  // The callee lies strictly inside the initializer's lexical block.
  const callee = value.childForFieldName('function');
  if (name && callee)
    return buildThisBinding(
      callee,
      name,
      owner.type === 'class' && !owner.childForFieldName('name'),
    );
}

function buildThisBinding(
  anchorNode: SyntaxNode,
  typeText: string,
  valueOwner = false,
): Record<string, Capture> {
  const m: Record<string, Capture> = {
    '@type-binding.this': nodeToCapture('@type-binding.this', anchorNode),
    '@type-binding.name': syntheticCapture('@type-binding.name', anchorNode, 'this'),
    '@type-binding.type': syntheticCapture('@type-binding.type', anchorNode, typeText),
  };
  if (valueOwner)
    m['@type-binding.value-owner'] = syntheticCapture('@type-binding.value-owner', anchorNode, '');
  return m;
}

// A call on the value returned by a getter does not target the getter.
// With one argument the arity filter can select its setter instead. Check
// the position of either accessor, since the other side can have a method.
export function isGetter(
  def: SymbolDefinition,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): boolean {
  if (def.type !== 'Method' || (def.parameterCount !== 0 && def.parameterCount !== 1)) return false;
  const facts = projectionDeclarations(scopes)?.get(def.filePath)?.projections;
  if (!facts) return false;
  const key = def.declarationRange
    ? def.declarationRange.startLine + ':' + def.declarationRange.startCol
    : def.ownerId && literalAccessKey(def.ownerId, site.name);
  if (!key) return false;
  const member = facts[key];
  if (member?.kind === 'method-access') return member.accessor;
  const owner = def.ownerId && scopes.defs.get(def.ownerId)?.declarationRange;
  if (!owner) return false;
  const shape = facts[owner.startLine + ':' + owner.startCol];
  return shape?.kind === 'shape' && !!shape.accessors?.[key];
}

export function literalAccessKey(ownerId: string, name: string) {
  return ownerId + '.' + name;
}

function replacedImport(
  def: SymbolDefinition,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
) {
  const name = site.explicitReceiver?.name;
  if (!name || site.receiverChain) return false;
  const replaced = projectionDeclarations(scopes)?.get(def.filePath)?.replacedLiteralMembers;
  if (!replaced) return false;
  const claim = lookupNameClaim(site.inScope, name, scopes, {
    purpose: 'value',
    position: site.atRange,
  });
  const owner = soleBindingDefinition(claim.bindings);
  if (owner?.filePath !== def.filePath || !owner.nameRange) return false;
  const binding = sourceRangeKey(owner.nameRange);
  return replaced[binding] || replaced[binding + '.' + site.name];
}

/** Instance fields live on each instance, outside the prototype chain read
 * by super. A static super lookup starts at the base constructor instead. */
export const rejectInstanceFieldInvocation: ScopeResolver['invocationRejection'] = (
  definition,
  site,
  filePath,
  scopes,
) => {
  const id = site.explicitReceiver?.typeId;
  if (id && scopes.defs.get(id)?.type === 'Function') {
    const writes = prototypeWrites.get(scopes.scopeTree);
    if (writes?.get(null)?.has(id) || writes?.get(site.name)?.has(id)) return 'inapplicable';
  }
  if (filePath !== definition.filePath && replacedImport(definition, site, scopes))
    return 'unknown';
  if (isGetter(definition, site, scopes)) return 'unknown';
  if (!isCallableFieldDefinition(definition)) return;
  if (site.explicitReceiver?.name === 'super') {
    const owner = lookupNameClaim(site.inScope, 'this', scopes).scope;
    if (!owner?.lookupPolicy?.ownsClassStaticReceiver) return 'inapplicable';
  } else if (
    site.receiverChain &&
    prototypeClass(site, scopes, decodeReceiverChain(site.receiverChain))
  ) {
    return 'inapplicable';
  }
};
