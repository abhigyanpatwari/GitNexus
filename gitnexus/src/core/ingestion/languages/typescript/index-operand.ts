import { indexAccessRoute } from '../../scope-resolution/passes/index-access.js';
import {
  bindsTypeParameter,
  lookupNameClaim,
  typeParameterAt,
} from '../../scope-resolution/scope/walkers.js';
import { soleBindingDefinition } from 'gitnexus-shared/scope-resolution/name-claims.js';
import {
  type IndexOperand,
  type MixedChainStep,
  type ReferenceSite,
  type ScopeId,
  type SourcePosition,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { indexOnlyElementType } from '../../type-extractors/shared.js';
import { isArrayElementIndex, decodeStringLiteral } from '../../utils/ecmascript-literals.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { MAX_CHAIN_DEPTH, unwrapTransparentReceiver } from '../../utils/call-analysis.js';
import { indexBindingDigest } from '../../utils/receiver-chain-codec.js';
import {
  clearsIndexedRead,
  emptyIndexBranch,
  recordClearedField,
  guardedExpression,
  leadingStatement,
  nullishGuard,
  type PreviousStatement,
} from './param-destructuring.js';
import type { ParamAccessGuard } from './module-kind.js';
import { projectionDeclarations } from './projection-declarations.js';
import { positionOf, type ReceiverGuards } from './receiver-guards.js';
import { tsAwaitedType } from './awaited.js';
import { isDirectEval } from './script-scope.js';
import { preservesClearedField, stablePredicateReceiver } from './receiver-stability.js';
import { terminatesBranch } from './write-paths.js';
import { outerParenthesizedExpression, type SyntaxNode } from '../../utils/ast-helpers.js';
import {
  canonicalTypeScriptName,
  literalMethodName,
  patternDeclaresName,
  unwrapLiteral,
  unwrappedType,
} from './identifiers.js';
import {
  INDEX_PREDICATE,
  indexInitializer,
  indexTypeParts,
  moduleStringKey,
  simpleIndexBranch,
  outerTsIndexParameter,
  numericIndexLiteral,
  CONSTANT_ARGUMENTS,
  simpleReceiver,
  tsDeclaredIndexValue,
  type TsIndexValueFacts,
} from './index-values.js';
import { assertedIndex } from './union-receiver.js';
import {
  allowsImplicitIndex,
  callStrictNullChecks,
  checksIndexedReads,
  classValue,
  projectAugmentsArray,
} from './global-declarations.js';
import {
  declaredNamespaceValue,
  type NamespaceMember,
} from '../../scope-resolution/scope/published-namespace-member.js';
import { isNamedType, tsAppliedName } from './interpret.js';
import { withoutTypeComments } from '../../utils/type-parameters.js';
import {
  isReadonlySequence,
  numericTupleElement,
  isNumberParameter,
  widenedIndex,
  NUMBER_PARAMETER,
  GUARDED_NUMBER_PARAMETER,
  TUPLE_BINDING_PREFIX,
  tupleElement,
  tupleElements,
  writtenArrayElement,
} from './tuple-elements.js';
import {
  appliedIndexSignature,
  boundIndexSignature,
  boundStaticIndex,
  enumIndexValue,
  indexKeyType,
  mappedIndexKey,
  objectProperties,
  propertyToken,
  signatureElement,
  signatureTuple,
  tupleIndex,
  tupleArrayOverridden,
  arrayElement,
  declaredIndexResult,
  declaredTupleOwner,
  uniqueDeclaration,
  type IndexKeyType,
  type IndexSignature,
  type ProjectionContext,
  indexedOwners,
  type IndexProperty,
} from './index-signatures.js';

const INVALID_INDEX_TYPE_NAMES = new Set([
  'boolean',
  'true',
  'false',
  'bigint',
  'null',
  'undefined',
  'object',
]);

type IndexRoute = Extract<ElementAccessRoute, { kind: 'index' }>;
type StatementEvidence<T> = Map<string, Map<number, T>>;
type IndexEffect = boolean | 'call';
type IndexBinding =
  | boolean
  | string
  | SyntaxNode
  | { name: string; statement: SyntaxNode }
  | { literal: string; widened: string };
type IndexState = IndexBinding | { declaration: SyntaxNode; key: IndexBinding; exposed: boolean };

interface BindingEvidence extends TsIndexValueFacts {
  parameters: StatementEvidence<IndexEffect>;
  bindings: StatementEvidence<IndexState>;
  captures?: Map<number, number>;
}

function parameterNamed(owner: SyntaxNode | null, name: string): SyntaxNode | undefined {
  const parameters = owner?.childForFieldName('parameters');
  if (!parameters) return;
  let match: SyntaxNode | undefined;
  for (const parameter of parameters.namedChildren) {
    // Another default can write the parameter or close over it before the body.
    if (hasEffectfulInitializer(parameter)) return;
    const binding = parameter.childForFieldName('pattern');
    if (binding?.type === 'identifier') {
      if (canonicalTypeScriptName(binding.text) === name) match = parameter;
    } else if (
      binding?.namedChildren.some((item) => !item.isExtra && !assignedTarget(item, undefined))
    )
      return;
  }
  return match;
}

const INDEX_IDENTIFIERS = [
  'identifier',
  'shorthand_property_identifier_pattern',
  'call_expression',
];

function plainInitializer(value: SyntaxNode, name: string) {
  const parent = value.parent;
  if (parent?.type !== 'variable_declarator' || parent.childForFieldName('value')?.id !== value.id)
    return false;
  const target = parent.childForFieldName('name');
  return target?.type === 'identifier' && canonicalTypeScriptName(target.text) !== name;
}

function preservesIndexType(statement: SyntaxNode, name: string): IndexEffect {
  if (statement.type === 'comment' || statement.type === 'empty_statement') return true;
  // Shadowing blocks direct writes, but the block can still call a closure.
  if (statement.type === 'statement_block')
    return statement.namedChildren.some(
      (child) => child.type === 'lexical_declaration' && localIndexDeclarator(child, name),
    )
      ? 'call'
      : false;
  if (statement.type === 'if_statement')
    return (
      !statement.childForFieldName('alternative') &&
      unwrapLiteral(statement.childForFieldName('condition'))?.type === 'false'
    );
  if (
    statement.parent?.type !== 'array' &&
    statement.type !== 'expression_statement' &&
    statement.type !== 'lexical_declaration' &&
    statement.type !== 'variable_declarator' &&
    statement.type !== 'variable_declaration'
  )
    return false;
  return indexReferences(statement, name);
}

function indexReferences(statement: SyntaxNode, name: string) {
  for (const id of statement.descendantsOfType(INDEX_IDENTIFIERS)) {
    if (id.type === 'call_expression') {
      if (isDirectEval(id)) return false;
    } else if (
      canonicalTypeScriptName(id.text) === name &&
      id.parent?.childForFieldName('index')?.id !== id.id &&
      !plainInitializer(id, name)
    )
      return false;
  }
  // Iteration, coercion and destructuring can also invoke a captured writer.
  if (statement.type === 'variable_declarator' && !mayCaptureLocal(statement)) return true;
  return CONSTANT_ARGUMENTS.has(statement.type) ? true : 'call';
}

/** Each statement's result for a name is fixed within this parse. Share it
 * across uses, including sites visited in a different order by the query. */
function evidenceBefore<T extends IndexState>(
  statement: SyntaxNode,
  name: string,
  cache: StatementEvidence<T>,
  initial: T,
  changed: (previous: SyntaxNode) => T | ((prior: T) => T) | undefined,
): T {
  let facts = cache.get(name);
  if (!facts) {
    facts = new Map();
    cache.set(name, facts);
  }
  const pending: (number | ((prior: T) => T))[] = [];
  let result = initial;
  for (
    let previous = statement.previousNamedSibling;
    previous;
    previous = previous.previousNamedSibling
  ) {
    const known = facts.get(previous.id);
    if (known !== undefined) {
      result = known;
      break;
    }
    pending.push(previous.id);
    const fact = changed(previous);
    if (typeof fact === 'function') pending.push(fact);
    else if (fact !== undefined) {
      result = fact;
      break;
    }
  }
  // Apply writes in source order. Each cache entry sees only the preceding writes.
  for (let i = pending.length - 1; i >= 0; i--) {
    const entry = pending[i];
    if (typeof entry === 'number') facts.set(entry, result);
    else result = entry(result);
  }
  return result;
}

function stableIndexBefore(statement: SyntaxNode, name: string, evidence: BindingEvidence) {
  return evidenceBefore<IndexEffect>(statement, name, evidence.parameters, true, (previous) => {
    const effect = preservesIndexType(previous, name);
    if (effect === false) return false;
    if (effect === 'call') return (prior) => (prior === false ? false : 'call');
  });
}

function initialParameter(
  statement: SyntaxNode,
  owner: SyntaxNode | null,
  name: string,
  evidence: BindingEvidence,
): boolean {
  if (parameterNamed(owner, name)?.childForFieldName('type')?.lastNamedChild?.text !== 'string')
    return false;
  return !!stableIndexBefore(statement, name, evidence);
}

// A mutable string initializer widens to the string index, even when the
// value started as a numeric-looking string. Keep computed templates separate.
const WIDENED_STRING = 'widened-string';
const GUARDED_KEY = 'optional:key:';

// Numeric properties with a sign, fraction or exponent use a hashed token.
// Such a property cannot name a fixed tuple slot.
function widenedNumericKey(key: string) {
  if (key === 'number') return key;
  if (key.startsWith('n:p:') && propertyToken(key.slice(4)).startsWith('p:'))
    return 'number@' + key.slice(4);
  return 'number@invalid';
}

// A primitive in the same domain subsumes a literal. Unknown constituents
// can change the result, so require a closed set of directly written types.
function literalUnionKey(type: SyntaxNode, value: SyntaxNode): string | undefined {
  const key = literalIndexType(value);
  if (!key || (key !== 'number' && !/^[nhp]:/u.test(key))) return;
  const isText = value.type === 'string' || value.type === 'template_string';
  const domain = isText ? 'string' : 'number';
  let exact = false;
  let broad = false;
  for (const part of indexTypeParts(type)) {
    if (part.type === 'literal_type') {
      const literal = part.firstNamedChild;
      exact ||=
        !!literal && (literal.type === 'string') === isText && literalIndexType(literal) === key;
    } else if (part.type === 'predefined_type' && /^(?:string|number)$/u.test(part.text))
      broad ||= part.text === domain;
    else return;
  }
  if (broad) return isText ? WIDENED_STRING : widenedNumericKey(key);
  if (exact) return key;
}

function inferredIndexType(value: SyntaxNode, exact: boolean, fresh = false) {
  if (value.type === 'as_expression') {
    const type = value.lastNamedChild;
    const operand = unwrapLiteral(value.firstNamedChild);
    if (operand && (type?.type === 'literal_type' || type?.type === 'predefined_type'))
      return literalUnionKey(type, operand);
    return;
  }
  const key = literalIndexType(value);
  if (exact || !key || key === 'string') return key;
  let widened = key;
  if (value.type === 'string' || value.type === 'template_string') widened = WIDENED_STRING;
  else if (key.startsWith('n:')) widened = widenedNumericKey(key);
  // A const literal stays exact until it enters a mutable binding.
  return fresh && key !== widened ? { literal: key, widened } : widened;
}

function localIndexType(
  declaration: SyntaxNode,
  owner: SyntaxNode | null,
  evidence: BindingEvidence,
): IndexBinding {
  const type = declaration.childForFieldName('type')?.lastNamedChild;
  if (type?.type === 'literal_type' && type.firstNamedChild)
    return literalIndexType(type.firstNamedChild) ?? true;
  const initial = indexInitializer(declaration.childForFieldName('value'));
  if (!initial) return !!type;
  const { node, exact } = initial;
  if (!type) {
    const statement = declaration.parent;
    const immutable = statement?.firstChild?.type === 'const';
    if (node.type === 'identifier' && statement?.namedChildCount === 1)
      return { name: canonicalTypeScriptName(node.text), statement };
    return inferredIndexType(node, exact, immutable) ?? false;
  }
  if (type.type === 'union_type' || type.type === 'parenthesized_type')
    return literalUnionKey(type, node) ?? false;
  if (type.text === 'number') return literalUnionKey(type, node) ?? true;
  if (type.text !== 'string') return true;
  if (node.type === 'identifier')
    return initialParameter(
      declaration.parent,
      owner,
      canonicalTypeScriptName(node.text),
      evidence,
    );
  return literalMethodName(node) !== undefined;
}

function localIndexDeclarator(statement: SyntaxNode, name: string) {
  if (statement.type !== 'lexical_declaration' && statement.type !== 'variable_declaration') return;
  return statement.namedChildren.find(
    (child) =>
      child.type === 'variable_declarator' &&
      canonicalTypeScriptName(child.childForFieldName('name')?.text ?? '') === name,
  );
}

function plainPatternValue(raw: SyntaxNode | null) {
  const value = indexInitializer(raw)?.node;
  if (value && (CONSTANT_ARGUMENTS.has(value.type) || literalMethodName(value) !== undefined))
    return value;
}

function assignedTarget(entry: SyntaxNode, position: number | undefined) {
  const field = entry.childForFieldName('key');
  if (field && field.type !== 'property_identifier') return;
  const binding = field ? entry.childForFieldName('value') : entry;
  const target = binding?.childForFieldName('left') ?? binding;
  if (target?.type !== 'identifier' && target?.type !== 'shorthand_property_identifier_pattern')
    return;
  const initial = binding?.childForFieldName('right');
  const fallback = initial && plainPatternValue(initial);
  // A default on another binding could overwrite the selected index.
  if (initial && !fallback) return;
  const key = position ?? canonicalTypeScriptName((field ?? target).text);
  return { key, name: canonicalTypeScriptName(target.text), fallback };
}

// Elisions advance the index. For a repeated target the last plain write wins.
function assignedPatternSlot(pattern: SyntaxNode, name: string) {
  let result;
  let position = 0;
  for (const entry of pattern.children) {
    if (entry.type === ',') position++;
    if (!entry.isNamed || entry.isExtra) continue;
    const slot = assignedTarget(entry, pattern.type === 'array_pattern' ? position : undefined);
    if (!slot) return;
    if (slot.name === name) result = slot;
  }
  return result;
}

// Inline one spread of the same literal shape. A hole in a source array can
// consult its prototype, so it cannot be treated like an elision in a pattern.
function* assignmentEntries(source: SyntaxNode, nested = false): Generator<SyntaxNode | undefined> {
  let present = false;
  for (const entry of source.children) {
    if (entry.isExtra) continue;
    if (entry.type === ',' && !present) yield undefined;
    present = entry.isNamed;
    if (!present) continue;
    if (entry.type !== 'spread_element') {
      yield entry;
      continue;
    }
    const spread = indexInitializer(entry.firstNamedChild)?.node;
    if (nested || spread?.type !== source.type) yield undefined;
    else yield* assignmentEntries(spread, true);
  }
}

function assignmentKey(source: SyntaxNode, entry: SyntaxNode, position: number) {
  if (source.type === 'array') return position;
  const field = entry.childForFieldName('key');
  if (entry.type === 'pair' && field?.type === 'property_identifier')
    return canonicalTypeScriptName(field.text);
}

function assignedPatternValue(pattern: SyntaxNode, source: SyntaxNode, name: string) {
  const slot = assignedPatternSlot(pattern, name);
  if (!slot) return;
  let position = 0;
  let selected: SyntaxNode | undefined;
  for (const entry of assignmentEntries(source)) {
    if (!entry) return;
    const key = assignmentKey(source, entry, position);
    if (key === undefined || key === '__proto__') return;
    const value = plainPatternValue(
      source.type === 'array' ? entry : entry.childForFieldName('value'),
    );
    // A second slot can install a closure that mutates the index on a later call.
    if (!value) return;
    if (key === slot.key) selected = value;
    position++;
  }
  // A missing object key or conflicting defaults can leave a union in TypeScript.
  if (selected && slot.fallback && slot.fallback.text !== selected.text) return;
  return selected ?? (source.type === 'array' ? slot.fallback : undefined);
}

function assignedIndexValue(statement: SyntaxNode | null, name: string) {
  let expression = statement;
  if (statement?.type === 'expression_statement') expression = statement.firstNamedChild;
  else if (
    statement?.type === 'variable_declarator' &&
    statement.childForFieldName('name')?.type === 'identifier'
  )
    expression = statement.childForFieldName('value');
  const assignment = unwrapLiteral(expression);
  if (assignment?.type !== 'assignment_expression') return;
  const target = unwrapLiteral(assignment.childForFieldName('left'));
  const value = indexInitializer(assignment.childForFieldName('right'))?.node;
  if (!value || !target) return;
  if (target.type === 'identifier' && canonicalTypeScriptName(target.text) === name) return value;
  if (
    (target.type === 'array_pattern' && value.type === 'array') ||
    (target.type === 'object_pattern' && value.type === 'object')
  )
    return assignedPatternValue(target, value, name);
}

function assignedIndexKey(declaration: SyntaxNode, value: SyntaxNode): string | false {
  const type = declaration.childForFieldName('type')?.lastNamedChild;
  if (type) return literalUnionKey(type, value) ?? false;
  const initial = indexInitializer(declaration.childForFieldName('value'));
  if (!initial) return false;
  if (initial.exact) {
    if (initial.node.type !== 'string' || value.type !== 'string') return false;
    const name = literalIndexType(initial.node);
    return name !== undefined && name === literalIndexType(value) && name;
  }
  const domain = inferredIndexType(initial.node, false);
  const next = inferredIndexType(value, false);
  if (domain === WIDENED_STRING) return next === domain && domain;
  if (typeof next !== 'string' || typeof domain !== 'string') return false;
  return (
    (domain === 'number' || widenedIndex(domain)) &&
    (next === 'number' || widenedIndex(next)) &&
    next
  );
}

function mutableIndex(state: IndexState) {
  return typeof state === 'object' && 'declaration' in state;
}

function hasEffectfulInitializer(declaration: SyntaxNode) {
  const value = declaration.childForFieldName('value');
  return !!value && !CONSTANT_ARGUMENTS.has(indexInitializer(value)?.node.type ?? '');
}

function mayCaptureLocal(declaration: SyntaxNode) {
  return (
    declaration.childForFieldName('name')?.type !== 'identifier' ||
    hasEffectfulInitializer(declaration)
  );
}

// A closure can capture a later let. Scan only the block's direct statements
// once, keeping the earliest possible capture. Hoisted functions apply throughout.
function firstCapture(block: SyntaxNode) {
  let first = Infinity;
  for (const node of block.namedChildren) {
    if (node.type === 'function_declaration' || node.type === 'generator_function_declaration')
      return block.startIndex;
    if (node.isExtra || node.type === 'empty_statement' || first < Infinity) continue;
    if (node.type === 'lexical_declaration' || node.type === 'variable_declaration')
      first = node.namedChildren.find(mayCaptureLocal)?.startIndex ?? Infinity;
    else first = node.startIndex;
  }
  return first;
}

function exposedIndex(block: SyntaxNode | null, local: SyntaxNode, evidence: BindingEvidence) {
  if (!block) return true;
  evidence.captures ??= new Map();
  let first = evidence.captures.get(block.id);
  if (first === undefined) {
    first = firstCapture(block);
    evidence.captures.set(block.id, first);
  }
  return first <= local.startIndex;
}

function afterIndexCall(prior: IndexState): IndexState {
  return mutableIndex(prior) && prior.exposed ? { ...prior, key: false } : prior;
}

// An uncertain write drops the declaration proof too. Otherwise a later
// assignment could revive a key that an earlier closure can still change.
function indexWrite(statement: SyntaxNode, name: string) {
  const preserved = preservesIndexType(statement, name);
  if (preserved === true) return;
  if (preserved === 'call') return afterIndexCall;
  const value = assignedIndexValue(statement, name);
  if (!value) return false;
  return (prior: IndexState): IndexState => {
    if (!mutableIndex(prior)) return false;
    const key = assignedIndexKey(prior.declaration, value);
    return key && { ...prior, key };
  };
}

function applyIndexDeclarators(first: SyntaxNode | null, name: string, prior: IndexState) {
  for (let next = first; next; next = next.nextNamedSibling) {
    const write = indexWrite(next, name);
    if (write === false) return false;
    if (write) prior = write(prior);
  }
  return prior;
}

/** A test, assignment or assertion can narrow an annotation to a numeric key. */
function unchangedBinding(
  statement: SyntaxNode,
  owner: SyntaxNode | null,
  name: string,
  evidence: BindingEvidence,
): IndexState {
  const parameter = parameterNamed(owner, name);
  const block = statement.parent;
  const branch = owner?.type === 'else_clause' ? owner.parent : owner;
  // A branch inherits the parameter declaration, but only a definite write
  // in this block can establish a new value. Earlier code may have captured it.
  const declaration =
    parameter ??
    (branch?.type === 'if_statement'
      ? parameterNamed(branch.parent?.parent ?? null, name)
      : undefined);
  let initial: IndexState = false;
  if (declaration && block)
    initial = {
      declaration,
      key: indexParameterValue(parameter),
      exposed: !parameter || exposedIndex(block, block, evidence),
    };
  return evidenceBefore<IndexState>(statement, name, evidence.bindings, initial, (previous) => {
    const local = localIndexDeclarator(previous, name);
    if (!local) {
      if (previous.type === 'lexical_declaration' || previous.type === 'variable_declaration')
        return (prior) => applyIndexDeclarators(previous.firstNamedChild, name, prior);
      return indexWrite(previous, name);
    }
    const key = localIndexType(local, owner, evidence);
    const current: IndexState =
      previous.firstChild?.type === 'let' || previous.type === 'variable_declaration'
        ? { declaration: local, key, exposed: exposedIndex(previous.parent, local, evidence) }
        : key;
    // A subsequent declarator can assign to this key in the same statement.
    return applyIndexDeclarators(local.nextNamedSibling, name, current);
  });
}

function indexParameterValue(parameter: SyntaxNode | undefined, primitive = false) {
  if (!parameter) return false;
  if (parameter.type !== 'required_parameter') return !primitive;
  const type = parameter.childForFieldName('type')?.lastNamedChild;
  if (type?.type === 'literal_type' && type.firstNamedChild)
    return literalIndexType(type.firstNamedChild) ?? true;
  if (type?.text === 'number') return NUMBER_PARAMETER;
  if (!type && parameter.parent?.parent?.type === 'function_declaration') {
    const initial = indexInitializer(parameter.childForFieldName('value'));
    if (initial?.exact && initial.node.type === 'string')
      return literalIndexType(initial.node) ?? false;
  }
  if (!primitive) return true;
  if (type?.type === 'union_type' || type?.type === 'parenthesized_type') return type;
  if (type?.text === 'string') return WIDENED_STRING;
  return false;
}

function indexKeyAt(
  statement: SyntaxNode,
  name: string,
  evidence: BindingEvidence,
  primitive: boolean,
  invoked: boolean,
  widen: boolean,
) {
  const scope = statement.parent;
  if (scope?.type === 'arrow_function')
    return indexParameterValue(parameterNamed(scope, name), primitive);
  const owner = scope?.parent ?? null;
  const prior = unchangedBinding(statement, owner, name, evidence);
  const state = invoked ? afterIndexCall(prior) : prior;
  const binding = mutableIndex(state) ? state.key : state;
  if (typeof binding === 'object' && 'literal' in binding)
    return widen ? binding.widened : binding.literal;
  return binding === true && primitive
    ? indexParameterValue(parameterNamed(owner, name), true)
    : binding;
}

// A numeric copy loses the parameter binding. A const copy can retain
// its module spelling if the declaration is also visible at the use.
function copiedIndexKey(
  key: string | boolean | SyntaxNode,
  subscript: SyntaxNode,
  name: string,
  evidence: BindingEvidence,
  exact: boolean,
) {
  if (key === NUMBER_PARAMETER) return 'number@*';
  if (key !== false || !exact) return key;
  return literalStringKey(moduleStringKey(subscript, name, evidence), true) ?? false;
}

// Follow aliases at their initializer, excluding later writes
// to the source. Other unchanged names keep using the ordinary binding.
function visibleIndexKey(
  subscript: SyntaxNode,
  statement: SyntaxNode | undefined,
  name: string,
  evidence: BindingEvidence,
  guarded: boolean,
  invoked: boolean,
) {
  if (!statement) return false;
  let widen = false;
  let guard: ReturnType<typeof priorIndexGuard>;
  for (let depth = 0; depth < MAX_CHAIN_DEPTH; depth++) {
    const key = indexKeyAt(
      guard?.test ?? statement,
      name,
      evidence,
      guarded || depth > 0,
      invoked && depth === 0,
      widen,
    );
    if (typeof key === 'object' && 'statement' in key) {
      if (guard) return false;
      widen ||= key.statement.firstChild?.type !== 'const';
      statement = key.statement;
      guard = priorIndexGuard(statement);
      name = key.name;
      continue;
    }
    const value =
      depth > 0 ? copiedIndexKey(key, subscript, name, evidence, !widen && !guard) : key;
    if (guard) return guardedIndexKey(guard.test, name, value, guard.positive, widen) ?? false;
    return value;
  }
  return false;
}

// Accept only a single surviving literal. Loose equality across domains can
// admit other property keys, for example '00' == 0.
function guardedUnionKey(type: SyntaxNode, literal: SyntaxNode, equal: boolean, strict: boolean) {
  const expected = literalIndexType(literal);
  if (!expected) return;
  let selected;
  for (const part of indexTypeParts(type)) {
    const value = part.firstNamedChild;
    if (part.type !== 'literal_type' || !value) return;
    const key = literalIndexType(value);
    const sameDomain = value.type === literal.type;
    if (!key || (!strict && !sameDomain)) return;
    if ((sameDomain && key === expected) !== equal) continue;
    if (selected && selected !== key) return;
    selected = key;
  }
  return selected;
}

function indexGuardComparison(guard: SyntaxNode, positive: boolean) {
  const test = unwrapLiteral(guard.childForFieldName('condition'));
  if (test?.type !== 'binary_expression') return;
  const op = test.childForFieldName('operator')?.text;
  const strict = op === '===' || op === '!==';
  if (!strict && op !== '==' && op !== '!=') return;
  const left = unwrapLiteral(test.childForFieldName('left'));
  const right = unwrapLiteral(test.childForFieldName('right'));
  const binding = left?.type === 'identifier' ? left : right;
  const literal = binding === left ? right : left;
  if (binding?.type !== 'identifier') return;
  if (literal?.type !== 'string' && literal?.type !== 'number') return;
  const equal = (op === '===' || op === '==') === positive;
  return { name: canonicalTypeScriptName(binding.text), literal, strict, equal };
}

function branchLiteralKey(guard: SyntaxNode, name: string, key: string | SyntaxNode) {
  if (
    typeof key === 'string' &&
    literalProperty(key).startsWith('p:') &&
    simpleIndexBranch(guard, name)
  )
    return key;
}

function guardedIndexKey(
  guard: SyntaxNode,
  name: string,
  key: string | boolean | SyntaxNode,
  positive: boolean,
  widen = false,
) {
  if (typeof key === 'boolean') return;
  const comparison = indexGuardComparison(guard, positive);
  if (!comparison) return branchLiteralKey(guard, name, key);
  const { literal, strict, equal } = comparison;
  // A test of the source does not narrow a separately saved key.
  if (comparison.name !== name) return strict && typeof key === 'string' ? key : undefined;
  if (typeof key === 'object') return guardedUnionKey(key, literal, equal, strict);
  const expected = literalIndexType(literal);
  // The guard may confirm an exact property key instead of narrowing a primitive.
  if (equal && key === expected) return key;
  // Loose equality has the same effect here only within one primitive type.
  const domain = isNumberParameter(key) ? 'number' : key;
  if (domain !== (literal.type === 'string' ? WIDENED_STRING : 'number')) return;
  return equal && !widen ? expected : key;
}

// A guard can narrow a direct read or the initializer of a copied key.
// Do not cross intervening statements that might change the binding.
function priorIndexGuard(
  statement: SyntaxNode | undefined,
  prior = statement?.previousNamedSibling,
) {
  if (prior?.type === 'if_statement') {
    const yes = prior.childForFieldName('consequence');
    const no = prior.childForFieldName('alternative')?.lastNamedChild ?? null;
    // The surviving branch must not change the receiver after the test.
    if (emptyIndexBranch(no) && terminatesBranch(yes)) return { test: prior, positive: false };
    if (emptyIndexBranch(yes) && terminatesBranch(no)) return { test: prior, positive: true };
  }
  const block = statement?.parent;
  if (prior || block?.type !== 'statement_block') return;
  const branch = block.parent;
  const test = branch?.type === 'else_clause' ? branch.parent : branch;
  if (test?.type === 'if_statement')
    return { test, positive: test.childForFieldName('consequence')?.id === block.id };
}

function arrayInitializer(node: SyntaxNode, parent: SyntaxNode, name: string) {
  const target = parent.childForFieldName('name');
  if (target?.type !== 'array_pattern' || parent.childForFieldName('value')?.id !== node.id)
    return false;
  // The initializer runs before iteration and defaults, but the pattern's
  // names already shadow outer keys. Avoid recursion on deeply nested slots.
  return target
    .descendantsOfType(INDEX_IDENTIFIERS)
    .every((id) => id.type === 'call_expression' || canonicalTypeScriptName(id.text) !== name);
}

function indexExpressionParent(node: SyntaxNode, parent: SyntaxNode, name: string) {
  if (parent.type === 'variable_declarator')
    return parent.parent?.namedChildCount === 1 &&
      (plainInitializer(node, name) || arrayInitializer(node, parent, name))
      ? parent.parent
      : undefined;
  if (parent.firstNamedChild?.id === node.id && RECEIVER_PATH.has(parent.type)) return parent;
}

function priorIndexEffect(
  node: SyntaxNode,
  name: string,
  evidence: BindingEvidence | undefined,
  guard: SyntaxNode | undefined,
) {
  // A slot guard cannot cross earlier expressions that may mutate the object.
  if (!evidence) return;
  const written = guard ? undefined : assignedIndexValue(node.previousNamedSibling, name);
  return written ?? stableIndexBefore(node, name, evidence);
}

// Only the right operand is reached under this test. An outer guard cannot
// account for a write in the left operand.
function logicalIndexGuard(parent: SyntaxNode, node: SyntaxNode, evidence?: BindingEvidence) {
  // A receiver check doesn't narrow a separately evaluated key.
  if (evidence || parent.childForFieldName('right')?.id !== node.id) return;
  const operator = parent.childForFieldName('operator')?.type;
  if (operator === '&&' || operator === '||') return { test: parent, positive: operator === '&&' };
}

// Only follow an operand up to its first execution scope. A condition or
// another expression evaluated first can narrow or replace the binding.
function indexUse(subscript: SyntaxNode, name: string, evidence?: BindingEvidence) {
  let guard: SyntaxNode | undefined;
  let logical: ReturnType<typeof logicalIndexGuard>;
  let written: SyntaxNode | undefined;
  let positive = false;
  let invoked = false;
  let node: SyntaxNode | undefined = subscript;
  for (
    let parent = node.parent;
    node && parent && parent.type !== 'arrow_function' && parent.type !== 'statement_block';
    parent = node?.parent ?? null
  ) {
    switch (parent.type) {
      case 'if_statement':
      case 'ternary_expression':
        if (guard || parent.childForFieldName('condition')?.id === node.id) return;
        guard = parent;
        positive = parent.childForFieldName('consequence')?.id === node.id;
        break;
      case 'sequence_expression':
      case 'array': {
        const effect = priorIndexEffect(node, name, evidence, guard);
        if (!effect) return;
        if (typeof effect === 'object') written ??= effect;
        invoked ||= effect === 'call';
        break;
      }
      case 'binary_expression':
        logical = logicalIndexGuard(parent, node, evidence);
        node = undefined;
        continue;
      default:
        node = indexExpressionParent(node, parent, name);
        continue;
    }
    node = parent;
  }
  const previous = guard ? undefined : node?.previousNamedSibling;
  const prior = guard ? undefined : (logical ?? priorIndexGuard(node, previous));
  return {
    previous,
    statement: prior?.test ?? node,
    guard: guard ?? prior?.test,
    positive: prior?.positive ?? positive,
    invoked,
    written,
  };
}

function indexOperandFromName(
  subscript: SyntaxNode,
  name: string,
  evidence: BindingEvidence,
  signed = false,
): IndexOperand | undefined {
  const receiver = subscript.childForFieldName('object');
  if (!simpleReceiver(receiver)) return;
  const use = indexUse(subscript, name, evidence);
  if (!use) return;
  const { statement, guard, positive } = use;
  // A compound receiver is evaluated before the key and can invoke a getter.
  const invoked = use.invoked || (receiver?.type !== 'identifier' && receiver?.type !== 'this');
  if (use.written) {
    if (!statement || invoked) return;
    const prior = unchangedBinding(statement, statement.parent?.parent ?? null, name, evidence);
    if (!mutableIndex(prior)) return;
    return literalIndexBinding(assignedIndexKey(prior.declaration, use.written) || undefined);
  }
  const value = visibleIndexKey(subscript, statement, name, evidence, !!guard || signed, invoked);
  if (guard && typeof value === 'string' && checkedElement(subscript))
    return literalIndexBinding(optionalOperand(value));
  if (guard) return literalIndexBinding(guardedIndexKey(guard, name, value, positive));
  if (typeof value === 'string') return literalIndexBinding(value);
  if (value === true || outerTsIndexParameter(subscript, name))
    return { kind: 'binding', value: name };
}

const RECEIVER_PATH = new Set([
  'non_null_expression',
  'subscript_expression',
  'member_expression',
  'call_expression',
  'parenthesized_expression',
  'expression_statement',
  'return_statement',
  'else_clause',
]);

function stringKey(value: string | undefined): 'string' | 'numeric-string' | undefined {
  if (value === undefined) return;
  return String(Number(value)) === value ? 'numeric-string' : 'string';
}

const mapProperties = new Set(Object.getOwnPropertyNames(Map.prototype).map(propertyToken));
const constructorProperties = new Set(
  [...Object.getOwnPropertyNames(Function.prototype), 'prototype'].map(propertyToken),
);
const arrayProperties = new Set(Object.getOwnPropertyNames(Array.prototype).map(propertyToken));

function literalStringKey(name: string | undefined, preserveName = false): string | undefined {
  if (name === undefined) return;
  // Compare exact spellings during local narrowing. Compact only the selected key.
  const token = preserveName ? 'p:' + name : propertyToken(name);
  return stringKey(name) === 'numeric-string' ? 'n:' + token : token;
}

/** A fixed nonnumeric prefix remains nonnumeric for every interpolation. A
 * purely interpolated template can have the type `${number}`. */
function templateIndex(node: SyntaxNode): string | undefined {
  const exact = literalStringKey(literalMethodName(node), true);
  if (exact) return exact;
  const first = node.firstNamedChild;
  if (
    first?.type === 'string_fragment' &&
    /^[a-z_$]/iu.test(first.text) &&
    !/^[in]/iu.test(first.text)
  )
    return 'string';
}

function numericIndexType(node: SyntaxNode): string | undefined {
  const value = numericIndexLiteral(node);
  if (typeof value === 'number') return 'n:p:' + String(value);
  if (typeof value === 'bigint') return 'bigint';
  return value;
}

function literalIndexType(node: SyntaxNode): string | undefined {
  switch (node.type) {
    case 'true':
    case 'false':
      return 'boolean';
    case 'null':
      return 'null';
    case 'arrow_function':
    case 'function_expression':
    case 'generator_function':
    case 'object':
    case 'array':
      return 'object';
    case 'string':
      return literalStringKey(literalMethodName(node), true);
    case 'template_string':
      return templateIndex(node);
    case 'number':
    case 'unary_expression':
      return numericIndexType(node);
  }
}

export function createTsIndexOperandClassifier(
  scriptLanguage?: string,
  guards?: ReceiverGuards,
): ((subscript: SyntaxNode, receiver?: SyntaxNode) => IndexOperand | undefined) | undefined {
  // An unannotated Vue script uses the TS grammar to parse JavaScript.
  if (scriptLanguage === '') return;
  const evidence: BindingEvidence = { parameters: new Map(), bindings: new Map() };
  // Consecutive method calls can share an indexed prefix. Only the branch
  // fact is invariant. Grouping still needs a separate check for each use.
  let previous: SyntaxNode | undefined;
  let checked: boolean | undefined;
  const classify = (subscript: SyntaxNode, receiver?: SyntaxNode): IndexOperand | undefined => {
    const node = unwrapLiteral(subscript.childForFieldName('index'));
    if (!node) return;
    const operand = tsIndexOperand(subscript, node, evidence);
    // Resolve a guarded parameter at its use. Its type may be constrained,
    // and a bare binding token carries no evidence of the guard.
    if (operand?.kind === 'binding' && guardedElement(subscript, receiver)) {
      const key = GUARDED_KEY + operand.value;
      if (!indexBindingDigest(key)) return literalIndexBinding(key);
    }
    if (operand?.kind !== 'literal') return operand;
    const { value } = operand;
    if (!numericOperand(value) && value !== WIDENED_STRING && !/^(?:[ph]:|<enum>\.)/u.test(value))
      return operand;
    if (previous !== subscript) {
      checked = checkedElement(subscript, node, receiver, guards);
      previous = subscript;
    }
    if (checked === false) return;
    if (checked || guardedElement(subscript, receiver))
      return { kind: 'literal', value: optionalOperand(value) };
    // The receiver chain can look up the parameter at the use site. A saved
    // subscript needs its numeric domain when the binding is captured.
    if (receiver && value === NUMBER_PARAMETER && node.type === 'identifier')
      return { kind: 'binding', value: canonicalTypeScriptName(node.text) };
    return operand;
  };
  return (subscript, receiver) =>
    publishedIndex(classify(subscript, receiver), subscript, receiver, guards);
}

function publishedIndex(
  operand: IndexOperand | undefined,
  subscript: SyntaxNode,
  receiver: SyntaxNode | undefined,
  guards: ReceiverGuards | undefined,
): IndexOperand | undefined {
  if (operand?.kind !== 'literal') return operand;
  const key = literalProperty(operand.value);
  if (!key.startsWith('p:')) return operand;
  const name = key.slice(2);
  const token = propertyToken(name);
  if (token.startsWith('p:')) return operand;
  if (guards && receiver) recordLiteralIndex(guards, receiver, subscript, name);
  return { kind: 'literal', value: operand.value.slice(0, -key.length) + token };
}

/** Keep the exact key at its use, independent of the chain's compact token. */
function recordLiteralIndex(
  guards: ReceiverGuards,
  receiver: SyntaxNode,
  subscript: SyntaxNode,
  key: string,
) {
  if (receiver.id !== subscript.id && outerParenthesizedExpression(subscript).id !== receiver.id)
    return;
  // A single saved literal can appear in many serialized receiver facts.
  if (key.length > 4096) return;
  const access = (guards.indexedAccess ??= {});
  const entry = (access[positionOf(receiver)] ??= { base: false, field: false });
  entry.key = key;
}

// A branch can establish the slot independently of optional chaining. Reuse
// the same immediate, write-free paths as a narrowed index parameter.
function checkedElement(
  subscript: SyntaxNode,
  node = subscript.childForFieldName('index'),
  receiver?: SyntaxNode,
  guards?: ReceiverGuards,
) {
  if (
    node?.type !== 'number' &&
    node?.type !== 'string' &&
    node?.type !== 'identifier' &&
    node?.type !== 'template_string'
  )
    return;
  const object = subscript.childForFieldName('object');
  const field = receiver && object?.type === 'member_expression' ? object : undefined;
  const base = field ? field.childForFieldName('object') : object;
  const root = base?.type === 'non_null_expression' ? unwrapTransparentReceiver(base) : base;
  if (root?.type !== 'identifier') return;
  const use = indexUse(subscript, canonicalTypeScriptName(root.text));
  if (receiver && guards && (field || guards.optionalParameters || guards.nullableParameters))
    receiverIndexGuard(guards, receiver, root, field, use);
  if (!field) return checkedRead(subscript, use);
}

function checkedRead(subscript: SyntaxNode, use: ReturnType<typeof indexUse>) {
  const guard = checkedPresence(subscript, use);
  if (guard !== 'null') return guard === 'undefined' || guard;
}

function checkedPresence(subscript: SyntaxNode, use: ReturnType<typeof indexUse>) {
  if (!use?.guard) {
    // TypeScript still checks an explicitly asserted receiver against its declared slot.
    if (
      clearsIndexedRead(use?.previous, subscript) &&
      outerParenthesizedExpression(subscript).parent?.type !== 'non_null_expression'
    )
      return false;
    return;
  }
  const condition = use.guard.childForFieldName(
    use.guard.type === 'binary_expression' ? 'left' : 'condition',
  );
  const guard = nullishGuard(condition, subscript, use.positive);
  if (guard) return guard;
  if (nullishGuard(condition, subscript, !use.positive)) return false;
}

function followingAccess(receiver: SyntaxNode) {
  const access = receiver.parent;
  if (
    access?.type === 'call_expression' &&
    access.childForFieldName('function')?.id === receiver.id
  )
    return access;
  if (
    (access?.type === 'member_expression' || access?.type === 'subscript_expression') &&
    access.childForFieldName('object')?.id === receiver.id
  )
    return access;
}

function optionalAccess(node: SyntaxNode) {
  return node.children.some((child) => child.type === 'optional_chain' || child.type === '?.');
}

// A comment or parenthesis can precede the actual right-hand side. The
// syntax tree decides whether the assignment really clears the receiver.
export function mayClearReceiver(text: string) {
  return /\bdelete\b|=\s*(?:\(|\/[*/]|null\b|undefined\b|void\b)/u.test(text);
}

// Skip the receiver walk in files with no guard, assertion or possible nullish write.
export function createInvocationGuard(
  text: string,
  previous: PreviousStatement,
  guards: ReceiverGuards,
) {
  const receiverWrite = mayClearReceiver(text);
  if (!receiverWrite && !/[?!]|\bif\b|&&|\|\|/u.test(text)) return;
  // Optional chains alone cannot clear a field. Only inspect earlier
  // statements when there is a possible test, deletion or nullish write.
  const check = /\b(?:if|delete|undefined|null|void)\b|&&|\|\||\?(?:[^.]|\.\d)/u.test(text)
    ? clearedInvocation
    : undefined;
  return (call: SyntaxNode | undefined) =>
    call ? invocationGuard(call, previous, check, receiverWrite, guards) : undefined;
}

// An optional receiver does not guard invocation of its nullable member.
// Follow only the leading callee so a preceding write cannot invalidate a test.
function invocationGuard(
  call: SyntaxNode,
  previous: PreviousStatement,
  check: typeof clearedInvocation | undefined,
  receiverWrite: boolean,
  guards: ReceiverGuards,
) {
  const target = call.childForFieldName('function');
  const written = unwrapLiteral(target);
  if (!written) return;
  const asserted = written.type === 'non_null_expression';
  const callee = asserted ? unwrapTransparentReceiver(written) : written;
  const optional = asserted || (call.childCount > 2 && optionalAccess(call));
  if (callee.type !== 'member_expression' && callee.type !== 'subscript_expression')
    return optional || undefined;
  const object = callee.childForFieldName('object');
  recordIndexedClear(receiverWrite, call, callee, object, previous, guards);
  if (!optional) {
    if (object?.type === 'call_expression' || object?.type === 'subscript_expression') return;
    if (uncheckedGroupedReceiver(call, target, callee, object)) return 'unavailable';
  }
  const use = invocationUse(call);
  if (!use) return;
  const { group, broken } = use;
  if (check?.(group, callee, previous, optional, receiverWrite, guards)) return 'unavailable';
  if (!optional) return guardedExpression(group, callee, previous);
  if (broken && !asserted && guardedExpression(group, callee, previous) !== true) return 'broken';
  return true;
}

// A direct test cannot restore a cleared field. A declaration in the arm
// can shadow the receiver, so only cross single-statement blocks.
function priorReadStatement(statement: SyntaxNode) {
  const block = statement.parent;
  const branch =
    block?.type === 'statement_block' && block.namedChildCount === 1 ? block.parent : block;
  const parent = branch?.type === 'else_clause' ? branch.parent : branch;
  if (parent?.type !== 'if_statement') return statement;
  const test = unwrapLiteral(parent.childForFieldName('condition'));
  if (test?.type === 'identifier' || (test?.type === 'member_expression' && simpleReceiver(test)))
    return parent;
  return statement;
}

function stableCallStatement(statement: SyntaxNode, field: SyntaxNode) {
  const call = statement.firstNamedChild;
  if (call?.type !== 'call_expression' || isDirectEval(call)) return false;
  const args = call.childForFieldName('arguments');
  if (args?.type !== 'arguments') return false;
  if (
    args.namedChildCount &&
    args.namedChildren.some((arg) => arg.type === 'identifier' || !CONSTANT_ARGUMENTS.has(arg.type))
  )
    return false;
  const callee = call.childForFieldName('function');
  if (callee?.type === 'identifier') return preservesClearedField(statement.parent, callee, field);
  if (callee?.type !== 'member_expression' || !simpleReceiver(callee)) return false;
  const object = callee.childForFieldName('object');
  // Repeating a short-circuited call cannot restore the skipped receiver.
  if (callee.childForFieldName('optional_chain') && object?.text === field.text) return true;
  if (object?.type !== 'identifier' || object.text === field.childForFieldName('object')?.text)
    return false;
  // Only an independent argument is outside the local closure environment.
  const fn = statement.parent?.parent;
  return (
    !!fn &&
    stablePredicateReceiver(call, object) &&
    patternDeclaresName(
      fn.childForFieldName('parameters') ?? fn.childForFieldName('parameter'),
      canonicalTypeScriptName(object.text),
    )
  );
}

function priorFieldClear(statement: SyntaxNode, previous: PreviousStatement, field?: SyntaxNode) {
  let prior = previous(field ? priorReadStatement(statement) : statement);
  for (let depth = 0; depth < MAX_CHAIN_DEPTH && prior; depth++) {
    if (prior.type === 'lexical_declaration') {
      if (prior.namedChildren.some(mayCaptureLocal)) return;
    } else if (
      !field ||
      prior.type !== 'expression_statement' ||
      !stableCallStatement(prior, field)
    )
      break;
    prior = previous(prior);
  }
  return prior;
}

// The optional subscript reads the array field before selecting an element.
// A clear of that field excludes the call, independently of the index value.
function recordIndexedClear(
  receiverWrite: boolean,
  call: SyntaxNode,
  callee: SyntaxNode,
  indexed: SyntaxNode | null,
  previous: PreviousStatement,
  guards: ReceiverGuards,
) {
  if (
    !receiverWrite ||
    indexed?.type !== 'subscript_expression' ||
    !indexed.childForFieldName('optional_chain')
  )
    return;
  const field = indexed.childForFieldName('object');
  if (field?.type !== 'member_expression') return;
  const use = invocationUse(call);
  if (use) recordEarlierFieldClear(field, callee, previous, guards, use.group);
}

export function recordEarlierFieldClear(
  field: SyntaxNode,
  use: SyntaxNode,
  previous: PreviousStatement,
  guards: ReceiverGuards,
  group = field,
) {
  const statement = leadingStatement(group);
  const prior = statement && priorFieldClear(statement, previous, field);
  if (prior) recordClearedField(prior, field, use, guards);
}

function clearedInvocation(
  group: SyntaxNode,
  callee: SyntaxNode,
  previous: PreviousStatement,
  optional: boolean,
  receiverWrite: boolean,
  guards: ReceiverGuards,
) {
  if (!optional && !receiverWrite) return false;
  // Optional invocation skips an absent function. It cannot re-establish
  // a value that the surrounding branch or a preceding write has excluded.
  if (optional && guardedExpression(group, callee, previous, true)) return true;
  const statement = leadingStatement(group);
  if (!statement) return false;
  const receiver = unwrapLiteral(callee.childForFieldName('object'));
  const prior = priorFieldClear(
    statement,
    previous,
    receiverWrite && receiver?.type === 'member_expression' ? receiver : undefined,
  );
  if (!prior) return false;
  // A reset of the receiver also invalidates a non-optional method. Do
  // not infer storage semantics from writes through an arbitrary setter.
  if (receiver?.type === 'identifier' && clearsIndexedRead(prior, receiver)) return true;
  if (receiver?.type === 'member_expression') recordClearedField(prior, receiver, callee, guards);
  return optional && clearsIndexedRead(prior, callee);
}

// Await and grouping end an optional chain. The producing call is still
// valid, but an unguarded consumer can no longer assume its result exists.
function invocationUse(call: SyntaxNode) {
  let expression = call;
  let broken = false;
  for (let depth = 0; depth < 2 * MAX_CHAIN_DEPTH; depth++) {
    let group = outerParenthesizedExpression(expression);
    if (group.parent?.type === 'await_expression')
      group = outerParenthesizedExpression(group.parent);
    const next = followingAccess(group);
    if (!next) return { group, broken };
    if (group.id !== expression.id && !optionalAccess(next)) broken = true;
    expression = next;
  }
}

/** Grouping ends optional chaining. In (xs[0]?.[1]).m(), m still
 * dereferences an undefined result unless the new chain is guarded. */
function guardedElement(subscript: SyntaxNode, use?: SyntaxNode) {
  const receiver = outerParenthesizedExpression(subscript);
  if (receiver.parent?.type === 'non_null_expression') return true;
  let access = followingAccess(receiver);
  if (!access || !optionalAccess(access)) return false;
  // One method step spans two syntax nodes, the member access and its call.
  for (let depth = 0; access && depth < 2 * MAX_CHAIN_DEPTH; depth++) {
    // The guard on the inner method is independent of how a caller uses its result.
    if (use && access.endIndex > use.endIndex) return true;
    const group = outerParenthesizedExpression(access);
    const next = followingAccess(group);
    if (next && group.id !== access.id && !optionalAccess(next)) return false;
    access = next;
  }
  return !access;
}

/** A direct field and a literal subscript read the same optional receiver. */
export function recordFieldReceiverGuard(guards: ReceiverGuards, receiver?: SyntaxNode) {
  if (
    (!guards.optionalParameters && !guards.nullableParameters) ||
    receiver?.type !== 'member_expression'
  )
    return;
  const object = receiver.childForFieldName('object');
  const root = object && unwrapTransparentReceiver(object);
  if (root?.type !== 'identifier') return;
  const use = indexUse(receiver, canonicalTypeScriptName(root.text));
  receiverIndexGuard(guards, receiver, root, undefined, use);
}

function guardedBase(root: SyntaxNode, receiver: SyntaxNode, use: ReturnType<typeof indexUse>) {
  const checked = checkedPresence(root, use);
  if (checked === false)
    return outerParenthesizedExpression(root).parent?.type === 'non_null_expression';
  return checked === true || guardedElement(root, receiver) || (checked ?? false);
}

/** The final method guard belongs to the result. Preserve earlier guards
 * independently while the original grouping and the tested paths are available. */
function receiverIndexGuard(
  guards: ReceiverGuards,
  receiver: SyntaxNode,
  root: SyntaxNode,
  field: SyntaxNode | undefined,
  use: ReturnType<typeof indexUse>,
) {
  const base =
    guards.optionalParameters || guards.nullableParameters
      ? guardedBase(root, receiver, use)
      : false;
  const guarded = field && (checkedRead(field, use) ?? guardedElement(field, receiver));
  if (!base && !guarded) return;
  guards.indexedAccess ??= {};
  guards.indexedAccess[positionOf(receiver)] = { base, field: !!guarded };
}

// (s?.read)() invokes a possibly missing value. Grouping ends the
// short circuit unless the call itself is optional or the receiver is known.
function uncheckedGroupedReceiver(
  call: SyntaxNode,
  target: SyntaxNode | null,
  callee: SyntaxNode,
  receiver: SyntaxNode | null,
) {
  if (
    target?.type !== 'parenthesized_expression' ||
    receiver?.type !== 'identifier' ||
    !optionalAccess(callee)
  )
    return false;
  const use = indexUse(call, canonicalTypeScriptName(receiver.text));
  if (!use?.statement) return false;
  const guard = use.guard && { test: use.guard, positive: use.positive };
  return uncheckedParameterRead(receiver, use.statement, guard);
}

function uncheckedParameterRead(
  receiver: SyntaxNode,
  statement: SyntaxNode,
  condition?: ReturnType<typeof priorIndexGuard>,
) {
  if (receiver.type !== 'identifier') return false;
  const parameter = parameterNamed(
    statement.parent?.parent ?? null,
    canonicalTypeScriptName(receiver.text),
  );
  if (!parameter) return false;
  const type = unwrappedType(parameter.childForFieldName('type')?.lastNamedChild);
  if (parameter.type !== 'optional_parameter' && type?.type !== 'union_type') return false;
  const arms =
    type?.type === 'union_type' ? Array.from(indexTypeParts(type), (arm) => arm.text) : [];
  const prior = condition ?? priorIndexGuard(statement);
  const guard =
    prior && nullishGuard(prior.test.childForFieldName('condition'), receiver, prior.positive);
  if (guard === true) return false;
  return (
    (guard !== 'undefined' &&
      (parameter.type === 'optional_parameter' || arms.includes('undefined'))) ||
    (guard !== 'null' && arms.includes('null'))
  );
}

// An optional receiver short-circuits the entire chain. An optional
// subscript only adds undefined if the selected return type admits it.
export function savedIndexRoute(producer: SyntaxNode, statement: SyntaxNode) {
  let node = producer;
  for (let depth = 0; ; depth++) {
    if (depth === MAX_CHAIN_DEPTH) return;
    const receiver = node.childForFieldName('object') ?? node.childForFieldName('function');
    if (!receiver) break;
    if (optionalAccess(node)) return guardedElement(receiver) ? 'index-call' : undefined;
    node = receiver;
  }
  const access = followingAccess(outerParenthesizedExpression(producer));
  const optional = access && optionalAccess(access);
  if (optional && !guardedElement(producer)) return;
  const route = optional ? 'index-access' : 'index';
  return uncheckedParameterRead(node, statement) ? `${route}-loose` : route;
}

// Parsed assignments survive config changes. Only a project that allows
// unchecked receiver reads can use these routes, including on cache replay.
export function resolveSavedIndexRoute(
  route: string,
  site: Pick<ReferenceSite, 'inScope'>,
  indexes: ScopeResolutionIndexes,
) {
  if (route !== 'index-loose' && route !== 'index-access-loose') return route;
  if (callStrictNullChecks(site, indexes) !== false) return;
  return route === 'index-loose' ? 'index' : 'index-access';
}

function literalIndexBinding(value: string | undefined): IndexOperand | undefined {
  if (value) return { kind: 'literal', value };
}

/** TypeScript preserves the literal in -0 but widens a signed numeric
 * identifier, including a const-asserted zero, to number. */
function signedIndexType(node: SyntaxNode, subscript: SyntaxNode, evidence: BindingEvidence) {
  const sign = node.childForFieldName('operator')?.text;
  if (sign !== '+' && sign !== '-') return;
  const key = unwrapLiteral(node.childForFieldName('argument'));
  if (key?.type !== 'identifier') return;
  const declared = indexOperandFromName(
    subscript,
    canonicalTypeScriptName(key.text),
    evidence,
    true,
  );
  let type: string | undefined;
  if (!declared) type = tsDeclaredIndexValue(key, subscript, evidence, literalStringKey);
  else if (declared.kind === 'literal') type = declared.value;
  if (
    isNumberParameter(type) ||
    type === 'number' ||
    type?.startsWith('n:') ||
    type?.startsWith(INDEX_PREDICATE)
  )
    return 'number';
}

function tsIndexOperand(
  subscript: SyntaxNode,
  node: SyntaxNode,
  evidence: BindingEvidence,
): IndexOperand | undefined {
  if (node.type === 'undefined') return { kind: 'literal', value: '<global>.undefined' };
  if (node.type === 'identifier') {
    const name = canonicalTypeScriptName(node.text);
    const declared = indexOperandFromName(subscript, name, evidence);
    if (declared) return declared;
    if (name === 'undefined') return { kind: 'literal', value: '<global>.undefined' };
  }
  const value =
    literalIndexType(node) ??
    (node.type === 'unary_expression'
      ? signedIndexType(node, subscript, evidence)
      : tsDeclaredIndexValue(node, subscript, evidence, literalStringKey));
  return literalIndexBinding(value);
}

function builtinArray(type: string, name: string, via: IndexRoute): boolean {
  if (type.endsWith('[]')) {
    const context = via.declarationContext;
    return (
      !context ||
      ![context.scope, context.useSite.inScope].some((scope) =>
        projectAugmentsArray(scope, context.indexes),
      )
    );
  }
  return (name === 'Array' || name === 'ReadonlyArray') && !via.hasDeclaration?.(name);
}

type OperandType = IndexKeyType | 'numeric-string' | 'property-key' | 'invalid';

function operandType(spelling: string): OperandType | undefined {
  if (isNumberParameter(spelling)) return 'number';
  if (spelling.startsWith('optional:')) spelling = spelling.slice('optional:'.length);
  if (INVALID_INDEX_TYPE_NAMES.has(spelling)) return 'invalid';
  if (spelling === 'numeric-string' || spelling.startsWith('n:')) return 'numeric-string';
  if (spelling === WIDENED_STRING || /^[ph]:/u.test(spelling)) return 'string';
  const named = indexKeyType(spelling);
  if (named) return named;
  return stringKey(decodeStringLiteral(spelling) ?? undefined);
}

/** An unchanged generic operand can only use indices admitted by its declared bound. */
function parameterIndexType(via: IndexRoute): OperandType | undefined {
  const ctx = via.declarationContext;
  if (!ctx || via.operand?.kind !== 'type') return;
  const key = via.operand.value;
  const tree = ctx.indexes.scopeTree;
  for (
    let scope = tree.getScope(ctx.operandBinding?.declaredAtScope ?? ctx.useSite.inScope);
    scope;
    scope = tree.getParent(scope.id)
  ) {
    const { range } = scope;
    const owner = scope.ownedDefs.find(
      (def) =>
        def.declarationRange?.startLine === range.startLine &&
        def.declarationRange.startCol === range.startCol,
    );
    const parameter = (scope.typeParameters ?? owner?.typeParameters)?.find((p) => p.name === key);
    if (!parameter) continue;
    if (
      !parameter.bound ||
      parameter.bound === 'keyof any' ||
      (parameter.bound === 'PropertyKey' && !via.hasDeclaration?.('PropertyKey'))
    )
      return 'property-key';
    return indexKeyType(parameter.bound);
  }
}

function builtinKey(container: string, name: string, via: IndexRoute): IndexKeyType | undefined {
  if (builtinArray(container, name, via)) return 'number';
  if (name === 'Record' && !via.hasDeclaration?.(name))
    return indexKeyType(typeApplicationArguments(container)?.[0]);
}

function matchesIndex(key: IndexKeyType, operand: OperandType): boolean {
  if (operand === 'number' || operand === 'numeric-string')
    return key === 'number' || key === 'string';
  return operand === key;
}

export function namespaceFieldOwner(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  base: string,
  key: string,
) {
  const members = declaredNamespaceValue(base, key, site.inScope, indexes, site.atRange);
  const member = members?.size === 1 && members.values().next().value;
  if (member) return namespaceElement(member, indexes);
}

/** Verify the original name and position before using a published binding. */
export function namespaceMemberBinding(member: NamespaceMember, indexes: ScopeResolutionIndexes) {
  const binding = indexes.scopeTree.getScope(member.scope)?.typeBindings.get(member.local);
  const at = member.def.nameRange;
  if (
    !binding?.bindingRange ||
    !at ||
    binding.bindingRange.startLine !== at.startLine ||
    binding.bindingRange.startCol !== at.startCol
  )
    return;
  return binding;
}

/** A namespace export keeps its own annotation or constructed type. */
function namespaceElement(member: NamespaceMember, indexes: ScopeResolutionIndexes) {
  const binding = namespaceMemberBinding(member, indexes);
  if (!binding) return;
  const { declaredAtScope: scope, rawName, lookupPosition: position } = binding;
  const def =
    binding.source === 'constructor-inferred'
      ? classValue(scope, rawName, indexes, position)
      : binding.source === 'annotation' &&
        declaredIndexResult(rawName, { scope, indexes, position });
  if (def && (def.type === 'Class' || def.type === 'Interface'))
    return { def, declaredSpelling: rawName };
}

function indexedResult(signature: IndexSignature, kind: OperandType) {
  return signature.numericValue && matchesIndex('number', kind)
    ? signature.numericValue
    : signature.value;
}

function constructedIndexOwner(
  signature: NonNullable<ReturnType<typeof boundIndexSignature>>,
  name: string,
  indexes: ScopeResolutionIndexes,
) {
  const def = classValue(signature.scope, name, indexes, signature.def.declarationRange);
  if (def?.type === 'Class') return { def, declaredSpelling: name };
}

function prototypeElement(
  signature: IndexSignature,
  operand: string,
  token: string,
  kind: OperandType,
  requiresGuard: boolean,
  acceptsOptional: boolean,
) {
  const member = mayNameProperty(
    signature.namedProperties,
    { kind: 'literal', value: operand },
    token,
  );
  if (member === 'unknown') return;
  if (member) return guardedPropertyValue(member, acceptsOptional);
  if (!requiresGuard && signature.key && matchesIndex(signature.key, kind))
    return indexedResult(signature, kind);
}

function staticElement(
  signature: IndexSignature,
  { token, kind }: NonNullable<ReturnType<typeof constructorIndexKey>>,
  requiresGuard: boolean,
  acceptsOptional: boolean,
) {
  const fields = signature.staticIndex;
  if (!fields) return;
  const named = fields.properties?.[token];
  if (named === null) return;
  if (typeof named === 'object' && 'optional' in named)
    return acceptsOptional ? named.optional : undefined;
  if (named !== undefined) return named;
  if (requiresGuard || objectProperties.has(token) || constructorProperties.has(token)) return;
  if (fields.number && matchesIndex('number', kind)) return fields.number;
  if (matchesIndex('string', kind)) return fields.string;
}

function concreteIndex(
  value: string,
  site: { inScope: ScopeId; atRange?: SourcePosition },
  indexes: ScopeResolutionIndexes,
) {
  if (value.startsWith(GUARDED_KEY)) {
    const operand = { kind: 'binding' as const, value: value.slice(GUARDED_KEY.length) };
    const route = indexAccessRoute(operand, site, indexes, {});
    const type = route.operand?.value;
    if (!type) return;
    const literal = literalStringKey(decodeStringLiteral(type) ?? undefined);
    if (literal) return optionalOperand(literal);
    const domain = tsOperandType(type, route);
    if (domain === 'string') return optionalOperand(WIDENED_STRING);
    if (domain === 'symbol' || domain === 'number') return optionalOperand(domain);
    return;
  }
  if (!value.startsWith(INDEX_PREDICATE)) return value;
  if (!site.atRange) return;
  const key = assertedIndex(
    value.slice(INDEX_PREDICATE.length),
    site.inScope,
    site.atRange,
    indexes,
  );
  if (key !== undefined) return key === 'number' ? key : literalStringKey(String(key));
}

function constructorIndexKey(
  operand: IndexOperand | undefined,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  prototype: boolean,
) {
  if (!operand || (prototype && operand.kind !== 'literal')) return;
  const key =
    operand.kind === 'literal'
      ? concreteIndex(operand.value, site, indexes)
      : indexKeyType(indexAccessRoute(operand, site, indexes, {}).operand?.value);
  if (!key) return;
  // A widened operand selects the index signature without naming a field.
  const token =
    !prototype && (key === WIDENED_STRING || key === 'optional:' + WIDENED_STRING)
      ? 'string'
      : exactProperty({ kind: 'literal', value: key });
  if (
    !token ||
    (token !== 'number' && token !== 'string' && !/^[hp]:/u.test(token)) ||
    (prototype && objectProperties.has(token))
  )
    return;
  const kind = operandType(key);
  if (kind) return { key, token, kind };
}

/** An indexed constructor is a value. Resolve the result type at its declaration. */
export function staticIndexOwner(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  base: string,
  operand?: IndexOperand,
  prototype = false,
  chain?: readonly MixedChainStep[],
) {
  const selected = constructorIndexKey(operand, site, indexes, prototype);
  if (!selected) return;
  const { key, token, kind } = selected;
  const owner = boundStaticIndex(
    base,
    token,
    {
      scope: site.inScope,
      position: site.atRange,
      indexes,
    },
    prototype,
    matchesIndex('number', kind),
  );
  if (!owner) return;
  if (owner.member && !prototype)
    return chain ? undefined : namespaceElement(owner.member, indexes);
  const { signature } = owner;
  const requiresGuard = needsIndexGuard(key, site.inScope, indexes);
  const acceptsOptional = guardedOperand(key) || callStrictNullChecks(site, indexes) === false;
  const value = prototype
    ? prototypeElement(signature, key, token, kind, requiresGuard, acceptsOptional)
    : staticElement(signature, selected, requiresGuard, acceptsOptional);
  if (!value) return;
  // A constructor can select a sequence whose elements are private to
  // the declaring file. Only the first subscript belongs to the class.
  if (chain) {
    if (typeof value !== 'string') return;
    return declaredTupleOwner(
      {
        rawName: value,
        source: 'annotation',
        declaredAtScope: signature.scope,
        lookupPosition: signature.def.declarationRange,
      },
      chain.slice(1),
      indexes,
      site,
    );
  }
  if (typeof value !== 'string')
    return constructedIndexOwner(signature, value.constructed, indexes);
  if (prototype && signature.def.typeParameters?.some((parameter) => parameter.name === value))
    return;
  const def = declaredIndexResult(
    value,
    {
      scope: signature.scope,
      position: signature.def.declarationRange,
      indexes,
    },
    prototype,
  );
  if (def?.type === 'Class' || def?.type === 'Interface') return { def, declaredSpelling: value };
}

function mayNameProperty(
  properties: readonly IndexProperty[] | undefined,
  operand: NonNullable<IndexRoute['operand']>,
  token: string | undefined,
  literal?: string,
): IndexProperty | 'unknown' | undefined {
  if (!properties) return;
  // An older cache may have recorded the presence or names of members without their types.
  if (!Array.isArray(properties) || typeof properties[0] === 'string') return 'unknown';
  if (operand.kind === 'literal' && operand.value === 'string') return 'unknown';
  if (operand.kind === 'type') {
    const name = decodeStringLiteral(operand.value);
    return properties.find((property) => property.name === name);
  }
  const name = token?.startsWith('p:') ? token.slice(2) : literal;
  if (name !== undefined) return properties.find((property) => property.name === name);
  if (token) return properties.find((property) => propertyToken(property.name) === token);
}

function literalProperty(value: string) {
  return value.replace(/^(?:n:)?optional:|^n:/u, '');
}

function exactProperty(operand: NonNullable<IndexRoute['operand']>): string | undefined {
  if (isNumberParameter(operand.value)) return 'number';
  if (operand.kind === 'literal') return literalProperty(operand.value);
  const name = decodeStringLiteral(operand.value);
  if (name !== null) return propertyToken(name);
}

export function indexedPropertyName(value: string, literal?: string) {
  const key = literalProperty(value);
  if (key.startsWith('p:')) return key.slice(2);
  if (literal !== undefined && propertyToken(literal) === key) return literal;
}

function namedElement(
  container: string,
  name: string,
  via: IndexRoute,
  token: string | undefined,
  previous: string | undefined,
): string | undefined {
  const context = via.declarationContext;
  // An Array member, such as length or push, is not the element the array holds.
  const arrayMember =
    token &&
    (arrayProperties.has(token) || objectProperties.has(token)) &&
    builtinArray(container, name, via);
  if (arrayMember) return via.rejectOperand?.();
  if (token && objectProperties.has(token)) return previous;
  if (token && (name === 'Map' || name === 'ReadonlyMap') && mapProperties.has(token))
    return previous;
  if (
    via.hasDeclaration?.('Object') ||
    (context && allowsImplicitIndex(context.useSite.inScope, context.indexes))
  )
    return previous;
  return via.rejectOperand?.();
}

function numericOperand(key: string | undefined) {
  return (
    key === NUMBER_PARAMETER ||
    widenedIndex(key) ||
    key === 'number' ||
    key?.startsWith('n:p:') ||
    key?.startsWith('n:h:')
  );
}

function optionalOperand(value: string): string {
  if (value === NUMBER_PARAMETER || value === 'number') return GUARDED_NUMBER_PARAMETER;
  if (value.startsWith('n:')) return 'n:optional:' + value.slice(2);
  return 'optional:' + value;
}

function resolveEnumOperand(via: IndexRoute): IndexRoute {
  const ctx = via.declarationContext;
  if (!ctx) return via;
  const member = enumIndexValue(via.operand?.value, ctx.useSite, ctx.indexes);
  if (!member) return via;
  const value = literalStringKey(member.name);
  if (!value) return via;
  return {
    ...via,
    operand: { kind: 'literal', value: member.optional ? optionalOperand(value) : value },
  };
}

function enumRecordKeys(container: string, via: IndexRoute): readonly string[] | undefined {
  if (!via.declarationContext || !container.startsWith('Record<') || via.hasDeclaration?.('Record'))
    return;
  const key = typeApplicationArguments(container)?.[0];
  return key ? boundIndexSignature(key, via.declarationContext)?.enumKeys : undefined;
}

function rejectsEnumRecordKey(
  container: string,
  via: IndexRoute,
  token: string | undefined,
  operand: OperandType,
): boolean {
  const keys = enumRecordKeys(container, via);
  if (!keys) return false;
  if (token?.startsWith('p:') || token?.startsWith('h:'))
    return !keys.some((key) => propertyToken(key) === token);
  if (operand === 'string' && keys.every((k) => stringKey(k) === 'numeric-string')) return true;
  // A signed identifier widens to number even when its value is an enum key.
  return operand === 'number' || operand === 'symbol' || operand === 'property-key';
}

function tsOperandType(value: string, via: IndexRoute): OperandType | undefined {
  if (value === '<global>.symbol') return via.hasDeclaration?.('Symbol') ? undefined : 'symbol';
  return operandType(value) ?? parameterIndexType(via);
}

function unguardedNumericRead(via: IndexRoute) {
  const context = via.declarationContext;
  const key = via.operand?.value;
  return (
    !!context && numericOperand(key) && checksIndexedReads(context.useSite.inScope, context.indexes)
  );
}

function indexedTupleElement(
  slots: readonly string[],
  via: IndexRoute,
  container: string,
  projectParameter: boolean,
  signature?: ReturnType<typeof boundIndexSignature>,
  immutable = isReadonlySequence(container),
): string | undefined {
  if (!via.operand) return;
  const index = tupleIndex(exactProperty(via.operand));
  const context = via.declarationContext;
  const guarded = acceptsOptionalIndex(via.operand.value, context);
  const unchecked = unguardedNumericRead(via);
  if (index === undefined && unchecked) return;
  let projection: ProjectionContext | undefined;
  function indexedTupleAlias(name: string) {
    if (!context) return;
    const head = tsAppliedName(name) ?? name;
    if (signature?.def.typeParameters?.some((p) => canonicalTypeScriptName(p.name) === head))
      return;
    const scope = signature?.scope ?? context.scope;
    if (head !== name) {
      const array = arrayElement(
        name,
        signature ?? {
          rawName: name,
          source: 'annotation',
          declaredAtScope: scope,
          lookupPosition: context.position,
        },
        context.indexes,
        true,
      );
      if (array) return array;
    }
    if (bindsTypeParameter(scope, head, context.indexes)) return;
    const alias = boundIndexSignature(head, {
      scope,
      indexes: context.indexes,
      position: signature?.def.declarationRange ?? context.position,
    });
    if (!alias) return;
    const args = head === name ? undefined : typeApplicationArguments(name);
    if ((alias.def.typeParameters?.length ?? 0) !== (args?.length ?? 0)) return;
    if (args && signature) {
      projection = { ...context, outer: { signature, args, outer: projection?.outer } };
    } else {
      projection = undefined;
      container = name;
    }
    signature = alias;
    // A numeric index signature alone does not make an array rest.
    return signature.tuple ?? (signature.array ? signature.value : undefined);
  }
  // A nested spread can end in either a fixed slot or an array.
  // Only the latter reads the destination tuple's array interface.
  const element =
    index === undefined
      ? tsOperandType(via.operand.value, via) === 'number' &&
        numericTupleElement(slots, guarded, via.operand.value)
      : tupleElement(
          slots,
          index,
          false,
          indexedTupleAlias,
          () => !context || (!unchecked && !tupleArrayOverridden(index, immutable, context)),
        );
  if (!element) return;
  const optional = element.endsWith('?');
  if (optional && !guarded) return;
  const value = optional ? element.slice(0, -1) : element;
  if (!context) return value;
  const slot = signature
    ? signatureElement(signature, container, projection ?? context, value, via.selectedMember)
    : value;
  // An in-bounds slot can have a private owner. Validate the position without
  // publishing the inaccessible spelling as a name in the consumer.
  if (signature && !slot && via.rejectOperand) return 'unknown';
  if (slot) return indexedTupleSlot(slot, context, projectParameter);
}

function indexedTupleSlot(
  slot: string,
  context: NonNullable<IndexRoute['declarationContext']>,
  projectParameter: boolean,
) {
  if (bindsTypeParameter(context.scope, slot, context.indexes)) {
    // The TS provider validates a final parameter against its own declaration scope.
    if (projectParameter) return slot;
    // Erasing Box<A> | B to Box would invent an owner. Keep a verified
    // parameter so dispatch resolves its bound where it was declared.
    const bound = typeParameterAt(context.scope, slot, context.indexes)?.parameter.bound;
    if (!bound || !isNamedType(bound)) return;
    return declaredIndexResult(slot, context) ? slot : undefined;
  }
  const alias = boundIndexSignature(slot, context);
  return alias?.tuple ? signatureTuple(alias, slot, context, alias.tuple) : slot;
}

function linkedIndexOperand(via: IndexRoute): IndexRoute | undefined {
  if (
    !via.operand?.value.startsWith(INDEX_PREDICATE) &&
    !via.operand?.value.startsWith(GUARDED_KEY)
  )
    return resolveEnumOperand(via);
  const context = via.declarationContext;
  const value = context && concreteIndex(via.operand.value, context.useSite, context.indexes);
  if (value) return { ...via, operand: { kind: 'literal', value } };
}

function checkedTsElement(
  container: string,
  via: ElementAccessRoute,
  previous: string | undefined,
  projectParameter = false,
): string | undefined {
  if (via.kind !== 'index') return previous;
  const resolved = linkedIndexOperand(via);
  if (!resolved) return via.rejectOperand?.();
  // A guard can still narrow this tuple binding. Its source's type
  // arguments do not describe an element of the unresolved slot.
  if (container.startsWith(TUPLE_BINDING_PREFIX)) return via.rejectOperand?.();
  container = withoutTypeComments(container);
  const tuple = tupleElements(container);
  if (tuple) {
    // The chain walker probes whether an intermediate spelling is itself indexable.
    if (!via.operand && !via.declarationContext) return container;
    return (
      indexedTupleElement(tuple, resolved, container, projectParameter) ?? via.rejectOperand?.()
    );
  }
  if (
    (isReadonlySequence(container) || container.startsWith('[')) &&
    container.endsWith('[]') &&
    builtinArray(container, '', via)
  )
    previous = writtenArrayElement(container) ?? previous;
  if (!via.operand) return previous;
  if (via.operand.value === '<global>.undefined')
    return via.hasDeclaration?.('undefined') ? previous : via.rejectOperand?.();
  const operand = tsOperandType(resolved.operand?.value ?? via.operand.value, resolved);
  if (operand === 'invalid') return via.rejectOperand?.();
  const context = via.declarationContext;
  if (!operand || !context) return previous;
  return selectedTsElement(container, resolved, previous, context, operand, projectParameter);
}

function broadTypeParameter(
  name: string,
  context: NonNullable<IndexRoute['declarationContext']>,
): boolean {
  const tree = context.indexes.scopeTree;
  for (let at = tree.getScope(context.scope); at; at = tree.getParent(at.id)) {
    const owner = at.ownedDefs.find(
      (d) =>
        d.declarationRange?.startLine === at.range.startLine &&
        d.declarationRange.startCol === at.range.startCol,
    );
    const parameter = (at.typeParameters ?? owner?.typeParameters)?.find((p) => p.name === name);
    if (parameter)
      return (
        !parameter.bound ||
        parameter.bound === 'keyof any' ||
        (parameter.bound === 'PropertyKey' &&
          !lookupNameClaim(at.id, 'PropertyKey', context.indexes, {
            purpose: 'type',
            position: context.position,
          }).bindings.length)
      );
  }
  return false;
}

/** Ordinary object members have exact declarations, even without an index signature. */
function indexedObjectOwner(name: string, context: ProjectionContext) {
  if (bindsTypeParameter(context.scope, name, context.indexes)) return;
  const owner = uniqueDeclaration(name, context);
  const at = owner?.declarationRange;
  if (!at || (owner.type !== 'Interface' && owner.type !== 'TypeAlias')) return;
  const fact = projectionDeclarations(context.indexes)?.get(owner.filePath)?.projections?.[
    at.startLine + ':' + at.startCol
  ];
  if (fact?.kind === 'shape' || fact?.kind === 'mapped') return owner;
}

function unresolvedIndexDomain(
  container: string,
  via: IndexRoute,
  previous: string | undefined,
  signature: ReturnType<typeof boundIndexSignature>,
  mapped: string | undefined,
  token: string | undefined,
): string | undefined {
  const name = container.split('<', 1)[0].trim();
  if (signature?.mappedKey) {
    const context = via.declarationContext;
    if (!context || !mapped) return previous;
    if (mappedIndexKey(signature, container, token) === 'property')
      return signatureElement(signature, container, context, signature.value, via.selectedMember);
    if (!broadTypeParameter(mapped, context)) return previous;
    if (via.operand?.value === mapped)
      return signatureElement(signature, container, context, signature.value);
  }
  const nativeMap = (name === 'Map' || name === 'ReadonlyMap') && !via.hasDeclaration?.(name);
  if (!signature && !nativeMap) {
    // A generic shape can give each named field a different type.
    // Its first type argument alone cannot select an element.
    const context = via.declarationContext;
    if (previous && name !== container && context && indexedObjectOwner(name, context)) return;
    return previous;
  }
  return namedElement(container, name, via, token, previous);
}

function constrainedTuple(name: string, context: NonNullable<IndexRoute['declarationContext']>) {
  const owner = typeParameterAt(context.scope, name, context.indexes);
  // A name in a constraint belongs to the scope that introduced the type parameter.
  if (owner?.scope.id !== context.scope || !owner.parameter.bound) return;
  const bound = owner.parameter.bound;
  const tuple = tupleElements(bound);
  if (tuple) return { tuple, readonlyTuple: isReadonlySequence(bound) };
}

function guardedOperand(operand?: string) {
  return operand?.startsWith('n:optional:') || operand?.startsWith('optional:');
}

function needsIndexGuard(key: string, scope: ScopeId, indexes: ScopeResolutionIndexes) {
  return !guardedOperand(key) && !!checksIndexedReads(scope, indexes);
}

function acceptsOptionalIndex(
  operand: string | undefined,
  context: IndexRoute['declarationContext'],
) {
  if (guardedOperand(operand)) return true;
  return !!context && callStrictNullChecks(context.useSite, context.indexes) === false;
}

function guardedPropertyValue(member: IndexProperty, acceptsOptional: boolean) {
  if (!member.optional || acceptsOptional) return member.value;
}

export function permitsOptional(guard: ParamAccessGuard | false) {
  return guard === true || guard === 'undefined';
}

export function indexedReceiverAccess(
  scope: ScopeId,
  binding: SourcePosition | undefined,
  site: { inScope: ScopeId; atRange?: SourcePosition } | undefined,
  indexes: ScopeResolutionIndexes,
) {
  const file = indexes.scopeTree.getScope(site?.inScope ?? scope)?.filePath;
  const guards = file ? projectionDeclarations(indexes)?.get(file)?.receiverGuards : undefined;
  const position = site?.atRange;
  const access = position && guards?.indexedAccess?.[position.startLine + ':' + position.startCol];
  if (
    binding &&
    guards?.optionalParameters?.[binding.startLine + ':' + binding.startCol] &&
    !permitsOptional(access?.base ?? false) &&
    indexes.scopeTree.getScope(scope)?.filePath === file &&
    (!site || callStrictNullChecks(site, indexes) !== false)
  )
    return null;
  return access;
}

// Only a missing key (null) permits fallback to a broader index signature.
function indexMemberElement(
  signature: ReturnType<typeof boundIndexSignature>,
  token: string | undefined,
  container: string,
  via: IndexRoute,
  context: NonNullable<IndexRoute['declarationContext']>,
  previous?: string,
) {
  if (!signature?.namedProperties) return null;
  const access = indexedReceiverAccess(
    context.scope,
    context.position,
    context.useSite,
    context.indexes,
  );
  if (access === null) return via.rejectOperand?.();
  // A literal-only shape needs the actual key. Its digest in the compact
  // receiver chain does not establish which declaration owns the read.
  let literal;
  if (
    via.operand.kind === 'literal' &&
    token?.startsWith('h:') &&
    !signature.key &&
    signature.def.type !== 'Class'
  ) {
    literal = indexedPropertyName(token, access?.key);
    if (literal === undefined) return via.rejectOperand?.();
  }
  const member = mayNameProperty(signature.namedProperties, via.operand, token, literal);
  if (member === 'unknown') return previous;
  if (!member) return null;
  const value = guardedPropertyValue(member, acceptsOptionalIndex(via.operand?.value, context));
  if (!value && member.optional) return via.rejectOperand?.();
  if (typeof value !== 'object')
    return signatureElement(signature, container, context, value, via.selectedMember);
  const owner = constructedIndexOwner(signature, value.constructed, context.indexes);
  if (owner && via.selectedMember && context.useSite.atRange)
    indexedOwners.set(context.useSite.atRange, owner);
}

// A nearer lexical declaration can reuse an outer type parameter's name.
export function constrainedParameterAt(
  name: string,
  scope: ScopeId,
  indexes: ScopeResolutionIndexes,
) {
  if (!bindsTypeParameter(scope, name, indexes)) return;
  let owner = typeParameterAt(scope, name, indexes);
  for (let depth = 0; owner && depth < MAX_CHAIN_DEPTH; depth++) {
    if (scope !== owner.scope.id) {
      const claim = lookupNameClaim(scope, name, indexes, { purpose: 'type' });
      if (claim.scope && indexes.scopeTree.getAncestors(claim.scope.id).includes(owner.scope.id))
        return {
          scope: claim.scope,
          local: soleBindingDefinition(claim.bindings),
          parameter: undefined,
        };
    }
    const bound = owner.parameter.bound;
    if (!bound || !bindsTypeParameter(owner.scope.id, bound, indexes)) break;
    name = bound;
    scope = owner.scope.id;
    owner = typeParameterAt(scope, name, indexes);
  }
  return owner;
}

function nativeArrayIndex(
  container: string,
  name: string,
  token: string | undefined,
  signature: ReturnType<typeof boundIndexSignature>,
  context: NonNullable<IndexRoute['declarationContext']>,
  operand: OperandType,
) {
  if (!matchesIndex('number', operand)) return;
  // Numeric types include negative and fractional keys, and keys beyond the
  // last array position. They can still select exact declared properties.
  const index = token && /^[ph]:/u.test(token) ? token : undefined;
  if (signature?.array && signature.def.type === 'TypeAlias') {
    const immutable = !!signature.readonlyArray || signature.array === 'ReadonlyArray';
    if (index !== undefined && tupleArrayOverridden(index, immutable, context)) return null;
    return;
  }
  if (!container.endsWith('[]') && name !== 'Array' && name !== 'ReadonlyArray') return;
  const value = arrayElement(
    container,
    {
      rawName: name,
      source: 'annotation',
      declaredAtScope: context.scope,
      lookupPosition: context.position,
    },
    context.indexes,
    true,
  );
  if (!value) return;
  const immutable = isReadonlySequence(container);
  return index !== undefined && tupleArrayOverridden(index, immutable, context) ? null : value;
}

function indexParameter(
  name: string,
  container: string,
  context: NonNullable<IndexRoute['declarationContext']>,
  projectParameter: boolean,
) {
  return (
    name === container &&
    (projectParameter
      ? constrainedParameterAt(name, context.scope, context.indexes)?.parameter
      : bindsTypeParameter(context.scope, name, context.indexes))
  );
}

function checkedArrayIndex(array: string | null, via: IndexRoute) {
  if (array === null || unguardedNumericRead(via)) return via.rejectOperand?.();
  return array;
}

function mappedIndexDomain(
  signature: ReturnType<typeof boundIndexSignature>,
  container: string,
  via: IndexRoute,
  context: NonNullable<IndexRoute['declarationContext']>,
) {
  if (!signature?.mappedKey) return;
  if (signature.optional && !acceptsOptionalIndex(via.operand.value, context)) return null;
  return signatureElement(signature, container, context, signature.mappedKey);
}

function selectedTsElement(
  container: string,
  via: IndexRoute,
  previous: string | undefined,
  context: NonNullable<IndexRoute['declarationContext']>,
  operand: OperandType,
  projectParameter: boolean,
): string | undefined {
  // checkedTsElement has established an operand and a declaration context.
  // Only the outer application can supply a fallback element. In Item<T>[]
  // the subscript selects an array slot, never a property of Item.
  const name = tsAppliedName(container) ?? container;
  const parameter = indexParameter(name, container, context, projectParameter);
  const token = exactProperty(via.operand);
  const signature = parameter
    ? undefined
    : appliedIndexSignature(
        container,
        context,
        token ?? operand,
        matchesIndex('number', operand),
        name,
      );
  if (signature === null) return via.rejectOperand?.();
  const array = nativeArrayIndex(container, name, token, signature, context, operand);
  if (array !== undefined) return checkedArrayIndex(array, via);
  const layout = parameter ? constrainedTuple(name, context) : signature;
  if (layout?.tuple)
    return (
      indexedTupleElement(
        layout.tuple,
        via,
        container,
        projectParameter,
        signature,
        !!layout.readonlyTuple,
      ) ?? via.rejectOperand?.()
    );
  const mapped = mappedIndexDomain(signature, container, via, context);
  if (mapped === null) return via.rejectOperand?.();
  const key = signature?.key ?? indexKeyType(mapped) ?? builtinKey(container, name, via);
  if (rejectsEnumRecordKey(container, via, token, operand))
    return namedElement(container, name, via, token, previous);
  const member = indexMemberElement(signature, token, container, via, context, previous);
  if (member !== null) return member;
  if (!key) return unresolvedIndexDomain(container, via, previous, signature, mapped, token);
  if (!matchesIndex(key, operand)) return namedElement(container, name, via, token, previous);
  if (needsIndexGuard(via.operand.value, context.useSite.inScope, context.indexes))
    return via.rejectOperand?.();
  if (!signature?.value || (token && objectProperties.has(token))) return previous;
  return signatureElement(
    signature,
    container,
    context,
    indexedResult(signature, operand),
    via.selectedMember,
  );
}

export function tsElementType(container: string, via: ElementAccessRoute): string | undefined {
  if (via.kind === 'await') return tsAwaitedType(container);
  // A namespace qualifier may denote an arbitrary published type, including
  // a shadowed built-in. The qualifier alone cannot prove which argument it yields.
  const qualified = container.includes('.') && container.split('<', 1)[0].includes('.');
  const previous = qualified ? undefined : indexOnlyElementType(container, via);
  const slot =
    !previous && (container.includes('<') || container.includes('.') || container.endsWith('[][]'))
      ? validateTsIndexElement(container, via)
      : checkedTsElement(container, via, previous);
  // Unknown can stand for an inaccessible tuple slot during validation.
  // It can never name a local class for the final member lookup.
  if (slot === 'unknown' && via.kind === 'index' && via.selectedMember) return;
  return slot;
}

/** A later use can guard a saved slot. An intermediate slot needs its own
 * guard, and short-circuiting that guard can still yield undefined at the end. */
export function savedIndexElement(
  container: string,
  via: IndexRoute,
  last: boolean,
  projectParameter = false,
) {
  const key = via.operand;
  if (!key) return;
  const optional = container.endsWith('?');
  if (optional) container = container.slice(0, -1);
  const guarded = guardedOperand(key.value);
  const plain = guarded
    ? { ...via, operand: { ...key, value: key.value.replace('optional:', '') } }
    : via;
  const type = validateTsIndexElement(container, plain, 'runtime', last && projectParameter);
  if (type) return optional ? type + '?' : type;
  if (!last && !guarded) return;
  const operand = guarded ? key : { ...key, value: optionalOperand(key.value) };
  const value = validateTsIndexElement(
    container,
    { ...via, operand },
    'runtime',
    last && projectParameter,
  );
  if (value) return value + '?';
}

/** A validator can follow written arrays, built-ins and declared signatures through nested indices. */
export function validateTsIndexElement(
  container: string,
  via: ElementAccessRoute,
  arrayKeys: 'type' | 'runtime' = 'type',
  projectParameter = false,
): string | undefined {
  if (via.kind !== 'index') return;
  const name = container.split('<', 1)[0].trim();
  let element: string | undefined;
  if (builtinArray(container, name, via)) {
    // A type-level number index also accepts fractions and negatives. A runtime
    // array index always has a short decimal token, never a hashed property key.
    if (
      arrayKeys === 'runtime' &&
      via.operand?.kind === 'literal' &&
      via.operand.value.startsWith('n:')
    ) {
      const token = exactProperty(via.operand);
      if (!token?.startsWith('p:') || !isArrayElementIndex(Number(token.slice(2)))) {
        return via.rejectOperand?.();
      }
    }
    element = container.endsWith('[]')
      ? container.slice(0, -2).trimEnd()
      : typeApplicationArguments(container)?.[0];
  } else if (name === 'Record' && !via.hasDeclaration?.(name)) {
    element = typeApplicationArguments(container)?.[1];
  }
  return checkedTsElement(container, via, element, projectParameter);
}
