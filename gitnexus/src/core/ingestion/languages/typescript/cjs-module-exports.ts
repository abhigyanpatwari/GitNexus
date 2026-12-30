/**
 * CommonJS module-export capture synthesis, shared by the JavaScript and
 * TypeScript emitters (#2723; TS parity per the #2729 review, F7).
 *
 * These declarations cannot come from the tree-sitter queries: the anonymous
 * default export takes its name from the FILE, which a query pattern cannot
 * see. They therefore had to be synthesized in the emitter — and living only in
 * `javascript/captures.ts` meant a `.ts` file emitted the default-export NODE
 * (the query and `labelOverride` are wired on both providers) while nothing
 * ever declared it. That is precisely the "found, zero callers" half-fix state
 * this issue set out to remove, reintroduced for TypeScript.
 *
 * Every grammar node named here exists in both `tree-sitter-javascript` and
 * `tree-sitter-typescript`, so one implementation serves both.
 *
 * Pure given the input nodes. No I/O, no globals.
 */

import { rangesEqual } from 'gitnexus-shared/scope-resolution/scope-tree.js';
import { type Capture, type CaptureMatch, type NameClaim } from 'gitnexus-shared';
import type { NamedTree } from '../../utils/named-tree.js';
import {
  FUNCTION_NODE_TYPES,
  nodeToCapture,
  sourceRangeKey,
  outerParenthesizedExpression,
  syntheticCapture,
  type SyntaxNode,
} from '../../utils/ast-helpers.js';
import { deriveDefaultExportHocName } from '../../ts-js-hoc-utils.js';
import {
  defaultExportNameCollides,
  isCommonJsModule,
  isExportsObject,
} from './cjs-export-assignment.js';
import { decodeStringLiteral } from '../../utils/ecmascript-literals.js';
import {
  canonicalTypeScriptName,
  isSymbolShadowed,
  isValueIdentifier,
  literalMethodName,
  numericLiteralValue,
} from './identifiers.js';
import { literalBindings } from './callable-aliases.js';
import { outerReference } from './default-factory.js';
import { hasMethodModifier, isClassField } from './callable-fields.js';
import type { LocalImportFacts } from './local-loaders.js';
import { recordPossibleCommonJsDefault } from './module-kind.js';

/**
 * Synthesize re-export markers for CJS forwarding assignments (#2723).
 *
 *   const lib = require('./lib');
 *   exports.forwarded = lib.imported;   // re-export of `imported` from ./lib
 *   const { imported } = require('./lib');
 *   exports.alsoForwarded = imported;   // same, through a named binding
 *
 * The right-hand side is an existing symbol rather than a function literal, so
 * no definition rule reaches it and importers of `forwarded` resolved to
 * nothing. Emitted with the `named-alias` vocabulary the destructured
 * `require()` form already uses, so `interpretJsImport` needs no new case.
 *
 * `exports.foo = localFn` (a locally DECLARED function) is deliberately not
 * handled here: the module scope already binds `localFn`, importers already
 * resolve through it, and synthesizing a second binding would re-create the
 * ambiguity the shadow guard exists to prevent.
 */
export function synthesizeCjsReExports(
  root: SyntaxNode,
  out: CaptureMatch[],
  validRequireCalls?: ReadonlyMap<number, ReadonlySet<string>>,
): void {
  // Namespace and named bindings introduced by require(), by local name.
  const namespaceSources = new Map<string, { source: string; node: SyntaxNode }>();
  const namedSources = new Map<string, { source: string; name: string; node: SyntaxNode }>();

  for (const child of root.namedChildren) {
    if (child.type !== 'lexical_declaration' && child.type !== 'variable_declaration') continue;
    for (const declarator of child.namedChildren) {
      if (declarator.type !== 'variable_declarator') continue;
      const value = declarator.childForFieldName('value');
      if (value === null || value.type !== 'call_expression') continue;
      const blockedNames = validRequireCalls?.get(value.id);
      if (
        validRequireCalls ? !blockedNames : value.childForFieldName('function')?.text !== 'require'
      )
        continue;
      const arg = value.childForFieldName('arguments')?.namedChild(0);
      if (arg === undefined || arg === null || arg.type !== 'string') continue;
      const source = arg.namedChild(0)?.text ?? arg.text.slice(1, -1);

      const nameNode = declarator.childForFieldName('name');
      if (nameNode === null) continue;
      if (nameNode.type === 'identifier') {
        if (blockedNames?.has(nameNode.text)) continue;
        namespaceSources.set(canonicalTypeScriptName(nameNode.text), { source, node: arg });
      } else if (nameNode.type === 'object_pattern') {
        for (const field of nameNode.namedChildren) {
          if (field.type === 'shorthand_property_identifier_pattern') {
            if (blockedNames?.has(field.text)) continue;
            namedSources.set(canonicalTypeScriptName(field.text), {
              source,
              name: field.text,
              node: arg,
            });
          } else if (field.type === 'pair_pattern') {
            const key = field.childForFieldName('key');
            const local = field.childForFieldName('value');
            if (
              key !== null &&
              local !== null &&
              local.type === 'identifier' &&
              !blockedNames?.has(local.text)
            )
              namedSources.set(canonicalTypeScriptName(local.text), {
                source,
                name: key.text,
                node: arg,
              });
          }
        }
      }
    }
  }

  if (namespaceSources.size === 0 && namedSources.size === 0) return;

  for (const child of root.namedChildren) {
    if (child.type !== 'expression_statement') continue;
    const assignment = child.namedChild(0);
    if (assignment === null || assignment.type !== 'assignment_expression') continue;

    const left = assignment.childForFieldName('left');
    if (left === null || left.type !== 'member_expression') continue;
    const receiver = left.childForFieldName('object');
    const exposed = left.childForFieldName('property');
    if (receiver === null || exposed === null || exposed.type !== 'property_identifier') continue;

    const isExportsReceiver =
      (receiver.type === 'identifier' && receiver.text === 'exports') ||
      (receiver.type === 'member_expression' &&
        receiver.childForFieldName('object')?.text === 'module' &&
        receiver.childForFieldName('property')?.text === 'exports');
    if (!isExportsReceiver) continue;

    const right = assignment.childForFieldName('right');
    if (right === null) continue;

    // `exports.fwd = ns.member`
    if (right.type === 'member_expression') {
      const ns = right.childForFieldName('object');
      const member = right.childForFieldName('property');
      if (ns === null || member === null || ns.type !== 'identifier') continue;
      const origin = namespaceSources.get(canonicalTypeScriptName(ns.text));
      if (origin === undefined) continue;
      out.push({
        '@import.statement': syntheticCapture('@import.statement', assignment, origin.source),
        '@import.kind': syntheticCapture('@import.kind', assignment, 'reexport-alias'),
        '@import.loader': syntheticCapture('@import.loader', origin.node, 'require'),
        '@import.name': syntheticCapture('@import.name', member, member.text),
        '@import.alias': syntheticCapture('@import.alias', exposed, exposed.text),
        '@import.source': syntheticCapture('@import.source', origin.node, origin.source),
      });
      continue;
    }

    // `exports.fwd = importedName`
    if (right.type === 'identifier') {
      const origin = namedSources.get(canonicalTypeScriptName(right.text));
      if (origin === undefined) continue;
      out.push({
        '@import.statement': syntheticCapture('@import.statement', assignment, origin.source),
        '@import.kind': syntheticCapture('@import.kind', assignment, 'reexport-alias'),
        '@import.loader': syntheticCapture('@import.loader', origin.node, 'require'),
        '@import.name': syntheticCapture('@import.name', right, origin.name),
        '@import.alias': syntheticCapture('@import.alias', exposed, exposed.text),
        '@import.source': syntheticCapture('@import.source', origin.node, origin.source),
      });
    }
  }
}

function ungroup(node: SyntaxNode | null): SyntaxNode | null {
  while (node?.type === 'parenthesized_expression')
    node = node.namedChildren.find((child) => child.type !== 'comment') ?? null;
  return node;
}

function isModuleIdentifier(node: SyntaxNode | null): boolean {
  node = ungroup(node);
  return node?.type === 'identifier' && canonicalTypeScriptName(node.text) === 'module';
}

// Each bit represents a value the binding may hold on a reachable path.
const enum WrapperValue {
  Original = 1,
  Truthy = 2,
  Falsy = 4,
  Nullish = 8,
  Unknown = 0b1111, // All four possibilities.
}

function literalWrapperValue(value: SyntaxNode | null, globalUndefined: boolean): WrapperValue {
  switch (value?.type) {
    case 'null':
      return WrapperValue.Nullish;
    case 'undefined':
      return globalUndefined ? WrapperValue.Nullish : WrapperValue.Unknown;
    case 'false':
      return WrapperValue.Falsy;
    case 'true':
    case 'object':
    case 'array':
    case 'arrow_function':
    case 'function_expression':
    case 'class':
      return WrapperValue.Truthy;
    case 'number':
    case 'string': {
      const literal =
        value.type === 'number' ? numericLiteralValue(value.text) : decodeStringLiteral(value.text);
      if (literal == null) return WrapperValue.Unknown;
      return literal ? WrapperValue.Truthy : WrapperValue.Falsy;
    }
    case 'unary_expression':
      if (value.childForFieldName('operator')?.type === 'void') return WrapperValue.Nullish;
  }
  return WrapperValue.Unknown;
}

const logicalWriteMask: Record<string, WrapperValue> = {
  '||': WrapperValue.Falsy | WrapperValue.Nullish,
  '??': WrapperValue.Nullish,
  '&&': WrapperValue.Original | WrapperValue.Truthy,
};

/**
 * In a direct synchronous IIFE the arguments run before the parameters and body.
 * Swap those two source intervals within each enclosing call. Nested calls keep
 * their internal order and every event stays inside its original call's extent.
 */
function evaluationPosition(node: SyntaxNode, at = node.endIndex): number {
  for (let child = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (parent.type !== 'call_expression') continue;
    const callee = parent.childForFieldName('function');
    const fn = ungroup(callee);
    if (fn?.type !== 'function_expression' && fn?.type !== 'arrow_function') continue;
    if (fn.children.some((token) => token.type === 'async')) continue;
    const args = parent.childForFieldName('arguments');
    if (args?.type !== 'arguments') continue;
    if (child.id === args.id) at -= args.startIndex - parent.startIndex;
    else if (child.id === callee.id) at += parent.endIndex - args.startIndex;
  }
  return at;
}

function callableReferences(root: SyntaxNode): Map<string, SyntaxNode[]> {
  const references = new Map<string, SyntaxNode[]>();
  for (const node of root.descendantsOfType(['identifier', 'shorthand_property_identifier'])) {
    const name = canonicalTypeScriptName(node.text);
    const uses = references.get(name);
    if (uses) uses.push(node);
    else references.set(name, [node]);
  }
  return references;
}

/** A local callable cannot execute before its first possible use or escape. */
function localCallableFirstUse(root: SyntaxNode) {
  let references: Map<string, SyntaxNode[]> | undefined;
  const byBinding = new Map<number, number>();
  return (fn: SyntaxNode): number => {
    const declaration = fn.type.endsWith('_declaration') ? fn : fn.parent;
    if (declaration !== fn && declaration?.type !== 'variable_declarator') return 0;
    const binding = declaration.childForFieldName('name');
    if (binding?.type !== 'identifier') return 0;
    const cached = byBinding.get(binding.id);
    if (cached !== undefined) return cached;
    references ??= callableReferences(root);
    if (references.has('eval')) return 0;
    let first = Infinity;
    for (const ref of references.get(canonicalTypeScriptName(binding.text)) ?? []) {
      if (ref.id === binding.id) continue;
      // A function declaration containing the reference may have been called before its source.
      if (ref.closest(['function_declaration', 'generator_function_declaration'])) {
        first = 0;
        break;
      }
      first = Math.min(first, evaluationPosition(ref, ref.startIndex));
    }
    byBinding.set(binding.id, first);
    return first;
  };
}

type WriteGuard = WrapperValue | 'conditional' | 'unreachable' | 'program';

function ifWriteGuard(parent: SyntaxNode, child: SyntaxNode): WriteGuard {
  const condition = parent.childForFieldName('condition');
  if (child.id === condition?.id) return WrapperValue.Unknown;
  const test = ungroup(condition)?.type;
  if (test !== 'true' && test !== 'false') return 'conditional';
  const consequence = child.id === parent.childForFieldName('consequence')?.id;
  return (test === 'true') === consequence ? WrapperValue.Unknown : 'unreachable';
}

function binaryWriteGuard(parent: SyntaxNode, child: SyntaxNode, write: SyntaxNode): WriteGuard {
  if (child.id !== parent.childForFieldName('right')?.id) return WrapperValue.Unknown;
  const left = ungroup(parent.childForFieldName('left'));
  const op = parent.childForFieldName('operator')?.type;
  if ((op === '&&' && left?.type === 'false') || (op === '||' && left?.type === 'true'))
    return 'unreachable';
  if (logicalWriteMask[op] && isModuleIdentifier(left) && ungroup(child)?.id === write.id)
    return logicalWriteMask[op];
  return 'conditional';
}

function wrapperWriteGuard(parent: SyntaxNode, child: SyntaxNode, write: SyntaxNode): WriteGuard {
  switch (parent.type) {
    case 'program':
      return 'program';
    case 'parenthesized_expression':
    case 'sequence_expression':
    case 'expression_statement':
    case 'statement_block':
    case 'else_clause':
    case 'variable_declarator':
    case 'lexical_declaration':
    case 'variable_declaration':
    case 'arguments':
      return WrapperValue.Unknown;
    case 'call_expression':
      return child.type === 'arguments' &&
        parent.children.some((token) => token.type === 'optional_chain' || token.type === '?.')
        ? 'conditional'
        : WrapperValue.Unknown;
    case 'if_statement':
      return ifWriteGuard(parent, child);
    case 'binary_expression':
      return binaryWriteGuard(parent, child, write);
    default:
      return 'conditional';
  }
}

function immediateInvocation(fn: SyntaxNode): SyntaxNode | undefined {
  const callee = outerParenthesizedExpression(fn);
  const call = callee.parent;
  if (call?.type === 'call_expression' && call.childForFieldName('function')?.id === callee.id)
    return call;
}

/** Unknown branch conditions join both paths. Indirect invocations have no known write position. */
function wrapperWriteExecution(
  write: SyntaxNode,
  firstUse: (fn: SyntaxNode) => number,
  afterLastExportStore: (at: number) => boolean,
): { when: WrapperValue; conditional: boolean } | { deferredAt: number } | undefined {
  let when = WrapperValue.Unknown;
  let conditional = false;
  let deferredCall: number | undefined;
  // If a later export could use either wrapper, an earlier one is not a proven final default.
  const deferred = (at: number) => {
    if (at === Infinity) return undefined;
    if (deferredCall === undefined) return { deferredAt: at };
    return afterLastExportStore(at) ? undefined : { deferredAt: 0 };
  };
  for (let child = write, parent = write.parent; parent; child = parent, parent = parent.parent) {
    if (FUNCTION_NODE_TYPES.has(parent.type) || parent.type === 'generator_function') {
      const call = immediateInvocation(parent);
      if (!call) return deferred(firstUse(parent));
      if (
        parent.type === 'generator_function' ||
        parent.children.some((token) => token.type === 'async')
      ) {
        // Even an async prefix or an immediately resumed generator must reach this call first.
        // An enclosing indirect function may itself have run before its declaration.
        deferredCall = evaluationPosition(call, call.startIndex);
      }
      continue;
    }
    const guard = wrapperWriteGuard(parent, child, write);
    switch (guard) {
      case 'program':
        return deferredCall === undefined ? { when, conditional } : deferred(deferredCall);
      case 'unreachable':
        return undefined;
      case 'conditional':
        conditional = true;
        break;
      default:
        when &= guard;
    }
  }
}

type WrapperEvent =
  | { at: number; kind: 'save'; savedAt: number }
  | { at: number; kind: 'deferred'; when: WrapperValue }
  | {
      at: number;
      kind: 'write';
      value: WrapperValue;
      when: WrapperValue;
      savedAt?: number;
      conditional?: boolean;
    };

/** A module-level var shares the CommonJS parameter. Other declarations shadow it. */
function hasWrapperBinding(root: SyntaxNode, captures: CaptureMatch[]): boolean {
  const scope = captures.find((capture) => capture['@scope.module']);
  const names = scope?.['@scope.name-claims']?.text;
  if (!names) return false;
  for (const claim of JSON.parse(names) as NameClaim[]) {
    if (claim.purpose === 'type' || canonicalTypeScriptName(claim.name) !== 'module') continue;
    const pos = { row: claim.range.startLine - 1, column: claim.range.startCol };
    let node: SyntaxNode | null = root.namedDescendantForPosition(pos);
    while (node && node.type !== 'program') {
      if (
        node.type === 'variable_declaration' ||
        node.type === 'ambient_declaration' ||
        node.type === 'class_static_block'
      )
        break;
      node = node.parent;
    }
    if (node?.type === 'program') return false;
  }
  return true;
}

/** A wrapper alias may reach the exports slot, but a different constant key cannot. */
function mayStoreExports(target: SyntaxNode | null): boolean {
  target = ungroup(target);
  switch (target?.type) {
    case 'member_expression':
      return (
        canonicalTypeScriptName(target.childForFieldName('property')?.text ?? '') === 'exports'
      );
    case 'subscript_expression': {
      const key = literalMethodName(target.childForFieldName('index'));
      return key === undefined || key === 'exports';
    }
    case 'pair_pattern':
      return mayStoreExports(target.childForFieldName('value'));
    case 'assignment_pattern':
    case 'object_assignment_pattern':
      return mayStoreExports(target.childForFieldName('left'));
    case 'array_pattern':
    case 'object_pattern':
    case 'rest_pattern':
      return target.namedChildren.some(mayStoreExports);
    default:
      return false;
  }
}

function lastPossibleExportStore(root: SyntaxNode): number {
  let last = -1;
  for (const write of root.descendantsOfType([
    'assignment_expression',
    'augmented_assignment_expression',
    'update_expression',
    'unary_expression',
  ])) {
    const op = write.childForFieldName('operator')?.type;
    if (write.type === 'unary_expression' && op !== 'delete') continue;
    if (!mayStoreExports(write.childForFieldName('left') ?? write.childForFieldName('argument')))
      continue;
    // A nested callable can make the store after its position in the source.
    if (write.closest([...FUNCTION_NODE_TYPES, 'generator_function'])) return Infinity;
    last = Math.max(last, write.endIndex);
  }
  return last;
}

function appendWrapperWrite(
  events: WrapperEvent[],
  root: SyntaxNode,
  { node, savedAt, globalUndefined }: LocalImportFacts['wrapperWrites'][number],
  execution: NonNullable<ReturnType<typeof wrapperWriteExecution>>,
): void {
  const declarator = node.type === 'variable_declarator';
  const direct = isModuleIdentifier(node.childForFieldName(declarator ? 'name' : 'left'));
  let op = node.childForFieldName('operator')?.type.replace(/=$/u, '');
  const assignment =
    direct && (declarator || node.type === 'assignment_expression' || logicalWriteMask[op]);
  const valueField = declarator ? 'value' : 'right';
  let value = assignment ? ungroup(node.childForFieldName(valueField)) : null;
  if (isModuleIdentifier(value)) return;
  if (
    (declarator || node.type === 'assignment_expression') &&
    value?.type === 'binary_expression' &&
    isModuleIdentifier(value.childForFieldName('left'))
  ) {
    const binary = value.childForFieldName('operator')?.type;
    if (logicalWriteMask[binary]) {
      op = binary;
      value = ungroup(value.childForFieldName('right'));
    }
  }
  const when = logicalWriteMask[op] ?? WrapperValue.Unknown;
  if ('deferredAt' in execution) {
    events.push({ at: execution.deferredAt, kind: 'deferred', when });
    return;
  }
  const alias = assignment ? savedAt : undefined;
  if (alias !== undefined) {
    const snapshot = root.namedDescendantForIndex(alias - 1);
    events.push({ at: evaluationPosition(snapshot, alias), kind: 'save', savedAt: alias });
  }
  events.push({
    at: evaluationPosition(node),
    kind: 'write',
    value: literalWrapperValue(value, globalUndefined),
    when: when & execution.when,
    savedAt: alias,
    conditional: execution.conditional,
  });
}

/** Advance once through stores and const snapshots, in the same order as the export sites. */
function wrapperAtExport(
  root: SyntaxNode,
  captures: CaptureMatch[],
  writes: LocalImportFacts['wrapperWrites'],
) {
  if (!hasWrapperBinding(root, captures)) return () => false;
  const events: WrapperEvent[] = [];
  const firstUse = localCallableFirstUse(root);
  let lastExportStore: number | undefined;
  const afterLastExportStore = (at: number) => {
    lastExportStore ??= lastPossibleExportStore(root);
    return at > lastExportStore;
  };
  for (const write of writes) {
    const execution = wrapperWriteExecution(write.node, firstUse, afterLastExportStore);
    if (execution) appendWrapperWrite(events, root, write, execution);
  }
  events.sort((a, b) => a.at - b.at);
  const snapshots = new Map<number, WrapperValue>();
  let index = 0;
  let current = WrapperValue.Original;
  let deferredWhen = 0;
  function apply(event: WrapperEvent) {
    switch (event.kind) {
      case 'save':
        snapshots.set(event.savedAt, current);
        return;
      case 'deferred':
        deferredWhen |= event.when;
        break;
      case 'write': {
        if (!(current & event.when)) return;
        const next =
          event.savedAt === undefined
            ? event.value
            : (snapshots.get(event.savedAt) ?? WrapperValue.Unknown);
        current = (event.conditional ? current : current & ~event.when) | next;
        break;
      }
    }
    if (current & deferredWhen) current = WrapperValue.Unknown;
  }
  return (position: number) => {
    while (index < events.length && events[index].at <= position) apply(events[index++]);
    return current === WrapperValue.Original;
  };
}

/**
 * Synthesize the scope declaration for `module.exports = <function>` (#2723).
 *
 * The graph node for this comes from the definition query, but the scope query
 * cannot produce its name: an anonymous default export takes its name from the
 * FILE, which a tree-sitter pattern has no access to. Without a declaration the
 * node exists and nothing resolves to it — the half-fixed state this issue's
 * first commit already had to correct once.
 *
 * A named function expression (`module.exports = function named() {}`) keeps
 * its own name; the anonymous forms use `deriveDefaultExportHocName`, the
 * convention already applied to anonymous default exports elsewhere.
 */
export function synthesizeCjsDefaultExport(
  root: SyntaxNode,
  filePath: string,
  out: CaptureMatch[],
  wrapperWrites: LocalImportFacts['wrapperWrites'],
): void {
  let hasWrapper: ReturnType<typeof wrapperAtExport> | undefined;
  for (const child of root.namedChildren) {
    if (child.type !== 'expression_statement') continue;
    const assignment = child.namedChild(0);
    if (assignment === null || assignment.type !== 'assignment_expression') continue;

    const left = assignment.childForFieldName('left');
    if (left === null || left.type !== 'member_expression') continue;
    if (left.childForFieldName('object')?.text !== 'module') continue;
    if (left.childForFieldName('property')?.text !== 'exports') continue;

    const value = assignment.childForFieldName('right');
    if (value === null) continue;
    if (
      value.type !== 'function_expression' &&
      value.type !== 'arrow_function' &&
      value.type !== 'generator_function'
    )
      continue;

    const ownName = value.childForFieldName('name');
    const name = ownName?.text ?? deriveDefaultExportHocName(filePath);

    // Mirror the worker's suppression: when the DERIVED name collides with a
    // callable the module already declares, emit nothing. Declaring it anyway
    // would bind a second callable under one name, merging two functions onto
    // one node and fabricating a self-recursive call edge (#2729 review F4).
    if (ownName === null && defaultExportNameCollides(assignment, root, name)) continue;
    hasWrapper ??= wrapperAtExport(root, out, wrapperWrites);
    const wrapperBinding = hasWrapper(assignment.startIndex);
    const exported = wrapperBinding && isCommonJsModule(root, filePath);
    if (wrapperBinding && !exported && /\.tsx?$/.test(filePath))
      recordPossibleCommonJsDefault(filePath, value);

    // Anchored on the INNER function so the declaration range matches the
    // `@scope.function` range — the same anchor discipline as every other
    // closure-binding rule.
    out.push({
      '@declaration.function': nodeToCapture('@declaration.function', value),
      '@declaration.name': syntheticCapture('@declaration.name', ownName ?? value, name),
      '@declaration.is-exported': syntheticCapture(
        '@declaration.is-exported',
        value,
        String(exported),
      ),
      '@declaration.is-default-export': syntheticCapture(
        '@declaration.is-default-export',
        value,
        String(exported),
      ),
      '@declaration.named-exports': syntheticCapture('@declaration.named-exports', value, '[]'),
    });
  }
}

/** An invoked method can mutate its receiver through this, even when grouped. */
export function isInvokedProperty(member: SyntaxNode) {
  const callee = outerReference(member);
  const call = callee.parent;
  return call?.type === 'call_expression' && call.childForFieldName('function')?.id === callee.id;
}

/** A read may continue through another member. Its eventual use decides
 * whether the class or its members could have been overwritten. */
export function isCjsPropertyRead(member: SyntaxNode, allowMemberValue = false): boolean {
  const start = outerParenthesizedExpression(member);
  let value = start;
  while (
    value.parent?.type === 'member_expression' ||
    value.parent?.type === 'subscript_expression'
  ) {
    value = outerParenthesizedExpression(value.parent);
  }
  const use = value.parent;
  switch (use?.type) {
    case 'assignment_expression':
      if (use.childForFieldName('right')?.id !== value.id) return false;
      return (
        start !== value ||
        (value.type === 'identifier' &&
          isExportsObject(use.childForFieldName('left')?.childForFieldName('object') ?? null))
      );
    case 'unary_expression':
      return use.childForFieldName('operator')?.type !== 'delete';
    case 'binary_expression':
      return !['||', '??', '&&'].includes(use.childForFieldName('operator')?.type ?? '');
    case 'variable_declarator':
      return start !== value || use.childForFieldName('name')?.id === value.id;
    case 'arguments':
    case 'template_substitution':
      return allowMemberValue && start !== value;
    case 'return_statement':
      return start !== value;
    case 'class':
    case 'class_declaration':
    case 'class_heritage':
    case 'extends_clause':
    case 'expression_statement':
    case 'new_expression':
    case 'call_expression':
    case 'type_query':
      return true;
    default:
      return false;
  }
}

/** Both field initializers and method bodies bind this. Their computed
 * keys are evaluated in the enclosing context, as are arrow functions. */
function thisBindingOwner(node: SyntaxNode): SyntaxNode | undefined {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (isClassField(parent) && parent.childForFieldName('value')?.id === node.id) return parent;
    if (parent.type === 'method_definition') {
      if (node.type === 'statement_block' || node.type === 'formal_parameters') return parent;
    } else if (
      parent.type === 'class_static_block' ||
      parent.type === 'generator_function' ||
      (FUNCTION_NODE_TYPES.has(parent.type) && parent.type !== 'arrow_function')
    )
      return parent;
    node = parent;
  }
}

export function wrapperThisBinding(node: SyntaxNode): boolean {
  return thisBindingOwner(node) === undefined;
}

function cjsExportAssignment(capture: CaptureMatch) {
  return capture['@_cjs.receiver'] ?? capture['@_cjs.module'];
}

/** A bare module binding may be an unrelated local. Mark a named export
 * only if the live property still holds this exact function expression. */
function publishCjsCallable(capture: CaptureMatch, slots: ReadonlyMap<string, SyntaxNode | null>) {
  const fn = capture['@declaration.function'];
  const name = capture['@declaration.name']?.text;
  if (!fn || !name) return capture;
  const value = slots.get(name);
  if (!value) return capture;
  const tag = '@declaration.named-exports';
  const marker = syntheticCapture(tag, value, JSON.stringify([name]));
  return rangesEqual(fn.range, marker.range) ? { ...capture, [tag]: marker } : capture;
}

type ObjectStore = { owner: Capture; key: string; value: SyntaxNode };

export function isStoredIdentifier(
  value: SyntaxNode | null | undefined,
): value is SyntaxNode & { type: 'identifier' | 'shorthand_property_identifier' } {
  return value?.type === 'identifier' || value?.type === 'shorthand_property_identifier';
}
type ObjectPublication = { names: string[]; at: number };

/** An object literal installs the value read at each field. A replaced or
 * overwritten field still reads its local but no longer publishes it. */
function objectPublications(
  stores: ReadonlyMap<string, ObjectStore>,
  slots: ReadonlyMap<string, SyntaxNode | null>,
  written: LocalImportFacts['writtenModuleBindings'],
) {
  const locals = new Map<string, ObjectPublication>();
  for (const { key, value } of stores.values()) {
    const name = canonicalTypeScriptName(value.text);
    let publication = locals.get(name);
    if (!publication) {
      publication = { names: [], at: value.startIndex };
      locals.set(name, publication);
    }
    if (slots.get(key)?.id !== value.id || (written?.get(name) ?? Infinity) <= value.startIndex)
      continue;
    publication.names.push(key);
    publication.at = value.startIndex;
  }
  return locals;
}

/** Only module declarations supply a top-level object literal. A nested
 * function can bind the same name. Variable initializers run in source order. */
function storedNames(root: SyntaxNode, name: Capture, publication: ObjectPublication) {
  const id = root.namedDescendantForPosition({
    row: name.range.startLine - 1,
    column: name.range.startCol,
  });
  const declaration = id.parent;
  if (!declaration || declaration.childForFieldName('name')?.id !== id.id) return;
  if (declaration.type === 'variable_declarator' && declaration.parent?.parent?.id === root.id)
    return declaration.endIndex <= publication.at ? publication.names : [];
  if (
    declaration.parent?.id === root.id &&
    (declaration.type === 'function_declaration' ||
      declaration.type === 'generator_function_declaration')
  )
    return publication.names;
}

function withCjsNames(capture: CaptureMatch, name: Capture, names: readonly string[]) {
  return {
    ...capture,
    // A shorthand or pair publishes a snapshot of a local value. Only the
    // class expression itself is declared on the live export slot.
    ...((!names.length || capture['@class.expression']) && {
      '@declaration.is-exported': {
        ...name,
        name: '@declaration.is-exported',
        text: String(names.length > 0),
      },
    }),
    ...(names.length > 0 && {
      '@declaration.named-exports': {
        ...name,
        name: '@declaration.named-exports',
        text: JSON.stringify(names),
      },
    }),
  };
}

/** A later function declaration may have executed before any immediate call.
 * Recheck earlier reads once all deferred writes and escapes are known. */
function invalidateCommonJsCalls(
  calls: LocalImportFacts['commonJsCalls'],
  complete: boolean,
  blocked: ReadonlySet<string>,
) {
  if (!calls || (complete && !blocked.size)) return;
  for (const site in calls) {
    const stored = calls[site];
    if (stored && (!complete || blocked.has(stored.key))) calls[site] = null;
  }
}

/** Strict equality (for example require.main === module) cannot pass
 * the wrapper to user code or change its properties. */
function identityComparison(node: SyntaxNode): boolean {
  const use = outerParenthesizedExpression(node).parent;
  if (use?.type !== 'binary_expression') return false;
  const op = use.childForFieldName('operator')?.type;
  return op === '===' || op === '!==';
}

/** Node's named-import scan stops at the first unsupported object member.
 * CommonJS callers can still read the entire object through require(). */
function namedExportField(field: SyntaxNode) {
  // The host scans unescaped identifiers and decodes quoted string keys.
  if (field.type === 'shorthand_property_identifier') return !field.text.includes('\\');
  if (field.type !== 'pair') return false;
  const key = field.childForFieldName('key');
  if (key?.type !== 'string' && (key?.type !== 'property_identifier' || key.text.includes('\\')))
    return false;
  const value = field.childForFieldName('value');
  if (isValueIdentifier(value)) return !value.text.includes('\\');
  return value?.type === 'true' || value?.type === 'false' || value?.type === 'null';
}

function namedExportFields(
  named: Set<string>,
  owner: SyntaxNode,
  fields: ReadonlyMap<string, SyntaxNode>,
) {
  named.clear();
  if (!namedExportTarget(owner, owner.parent)) return;
  for (const [key, field] of fields) {
    if (!namedExportField(field)) return;
    named.add(key);
    // A comment after a pair's value ends Node's scan after that key.
    if (field.type === 'pair' && field.nextSibling?.type === 'comment') return;
  }
}

function namedExportTarget(owner: SyntaxNode, member: SyntaxNode | null) {
  if (owner.type === 'subscript_expression' || owner.text.includes('\\')) return false;
  if (member?.childForFieldName('property')?.text.includes('\\')) return false;
  if (member?.type === 'assignment_expression')
    return member.childForFieldName('right')?.type === 'object';
  return (
    member?.type !== 'subscript_expression' || member.childForFieldName('index')?.type === 'string'
  );
}

/** Follow explicit stores and replacements until the wrapper escapes.
 * The graph pass also records references and snapshots for immediate calls. */
function commonJsStores(
  tree: Pick<NamedTree, 'root' | 'nodes'>,
  aliases: ReadonlySet<string>,
  facts?: LocalImportFacts,
) {
  // The HTTP pass needs both the complete CommonJS object and the subset
  // Node exposes through named ES imports. Both share the same invalidations.
  const named = facts ? undefined : new Set<string>();
  const written = facts?.writtenModuleBindings;
  const calls = facts?.commonJsCalls;
  // Keep the current value until every immediate call has been visited.
  // A deferred write can execute on either side of an object replacement,
  // so it blocks its key throughout.
  let slots = new Map<string, SyntaxNode | null>();
  let initial = calls ? slots : undefined;
  let replacing: { end: number; previous: typeof slots } | undefined;
  let duplicates: Set<string> | undefined;
  const blocked = new Set<string>();
  // Alias uses in hoisted functions may precede their initializers.
  const reads = new Map<string, string>();
  const unsafe = new Set<string>();
  let objectStores: Map<string, ObjectStore> | undefined;
  let detached = false;
  let moduleDetached = false;
  let exportedObject: { id: number; mutable: boolean } | undefined;

  // Replacing exports only detaches the alias. Replacing module.exports
  // also discards the old properties. Follow only a direct object literal.
  function replace(owner: SyntaxNode, value: SyntaxNode | null) {
    if (value?.type !== 'object') return false;
    detached = true;
    if (owner.type === 'identifier') {
      initial = undefined;
      return true;
    }
    const fields = literalBindings(value);
    if (!fields) return false;
    if (calls) {
      replacing = { end: value.endIndex, previous: slots };
      slots = new Map();
    } else slots.clear();
    duplicates?.clear();
    const marker = facts && syntheticCapture('@reference.property-owner', owner, '');
    if (named) {
      exportedObject = { id: value.id, mutable: false };
      namedExportFields(named, owner, fields);
    }
    for (const [key, field] of fields) {
      const stored = ungroup(field.childForFieldName('value') ?? field);
      slots.set(key, stored);
      if (marker && isStoredIdentifier(stored)) {
        objectStores ??= new Map();
        objectStores.set(sourceRangeKey(nodeToCapture('@reference.value-ref', stored).range), {
          owner: marker,
          key,
          value: stored,
        });
      }
    }
    return true;
  }
  function directValue(node: SyntaxNode) {
    const assignment = node.parent;
    if (
      assignment?.type !== 'assignment_expression' ||
      assignment.childForFieldName('left')?.id !== node.id ||
      assignment.parent?.type !== 'expression_statement' ||
      assignment.parent.parent?.id !== tree.root.id
    )
      return null;
    return ungroup(assignment.childForFieldName('right'));
  }

  function storedCommonJsMember(owner: SyntaxNode, key: string) {
    if (owner.type === 'identifier') return initial?.get(key);
    // The assignment happens only after all object fields have been evaluated.
    if (replacing && owner.startIndex < replacing.end) return replacing.previous.get(key);
    return slots.get(key);
  }

  function snapshot(owner: SyntaxNode, member: SyntaxNode) {
    const property = member.childForFieldName('property');
    const name = property ?? member.childForFieldName('index');
    if (!calls || !name) return false;
    const site = sourceRangeKey(syntheticCapture('@reference.call.member', name, '').range);
    if (!Object.hasOwn(calls, site)) return false;
    const key = property ? canonicalTypeScriptName(property.text) : literalMethodName(name);
    if (!key || blocked.has(key)) return true;
    const value = storedCommonJsMember(owner, key);
    if (!value || value.endIndex > member.startIndex) return true;
    const range = syntheticCapture('@reference.value-ref', value, '').range;
    if (isStoredIdentifier(value)) {
      const local = canonicalTypeScriptName(value.text);
      if ((written?.get(local) ?? Infinity) > value.startIndex) calls[site] = { key, range, local };
    } else if (
      (FUNCTION_NODE_TYPES.has(value.type) || value.type === 'generator_function') &&
      !(
        value.type === 'method_definition' &&
        value.children.some((c) => c.type === 'get' || c.type === 'set')
      )
    ) {
      calls[site] = { key, range };
    }
    return true;
  }

  function storeCommonJsProperty(owner: SyntaxNode, key: string, value: SyntaxNode | null) {
    if (!value) blocked.add(key);
    else if (detached && owner.type === 'identifier') initial?.set(key, value);
    else if (!calls) slots.set(key, slots.has(key) ? null : value);
    else {
      if (slots.has(key)) {
        duplicates ??= new Set();
        duplicates.add(key);
      }
      slots.set(key, value);
    }
  }

  function observe(owner: SyntaxNode | null) {
    if (!owner || !isExportsObject(owner)) return false;
    const member = owner.parent;
    // A deferred write could have run before the module variable was reassigned.
    if (moduleDetached && owner.type !== 'identifier')
      return (
        member !== null &&
        directValue(member.type === 'assignment_expression' ? owner : member) !== null
      );
    if (member?.type === 'assignment_expression') return replace(owner, directValue(owner));
    if (!member || member.childForFieldName('object')?.id !== owner.id) return false;
    if (named && isInvokedProperty(member)) return false;
    if ((calls && snapshot(owner, member)) || isCjsPropertyRead(member)) return true;
    return observeExportMember(owner, member);
  }

  function observeExportMember(owner: SyntaxNode, member: SyntaxNode) {
    const property = member.childForFieldName('property');
    const key = property
      ? canonicalTypeScriptName(property.text)
      : literalMethodName(member.childForFieldName('index'));
    if (!key || key === '__proto__') return false;
    const parent = member.parent;
    if (parent?.type === 'variable_declarator') {
      const alias = canonicalTypeScriptName(parent.childForFieldName('name')?.text ?? '');
      if (!aliases.has(alias) || reads.has(alias)) return false;
      reads.set(alias, key);
      return true;
    }
    if (named && !(detached && owner.type === 'identifier') && namedExportTarget(owner, member))
      named.add(key);
    storeCommonJsProperty(owner, key, directValue(member));
    return true;
  }
  // A top-level var redeclares a wrapper parameter. A fresh initializer
  // detaches that parameter only. A declaration without a value does nothing.
  function detachWrapperVariable(node: SyntaxNode, spelling: string) {
    if (!named) return;
    const declaration = node.parent;
    if (declaration?.childForFieldName('name')?.id !== node.id) return;
    // A function declaration can replace the parameter before any store.
    if (declaration.parent?.id === tree.root.id) return false;
    if (
      declaration.type !== 'variable_declarator' ||
      declaration.parent?.parent?.id !== tree.root.id
    )
      return;
    if (declaration.parent.type !== 'variable_declaration') return false;
    const value = ungroup(declaration.childForFieldName('value'));
    if (!value) return true;
    if (value.type !== 'object') return false;
    if (spelling === 'exports') return replace(node, value);
    moduleDetached = true;
    return true;
  }

  // Reading a getter can write to its receiver or pass it to another function.
  // Track only the current HTTP export object. Arrows inherit the getter's this.
  function intactReceiver(node: SyntaxNode) {
    const owner = thisBindingOwner(node);
    if (!owner) return false;
    if (
      exportedObject &&
      node.type === 'this' &&
      owner.type === 'method_definition' &&
      owner.parent?.id === exportedObject.id &&
      hasMethodModifier(owner, 'get')
    ) {
      const member = outerReference(node).parent;
      if (!isCjsPropertyRead(node, true) || (member && isInvokedProperty(member)))
        exportedObject.mutable = true;
    }
    return true;
  }

  function intact(node: SyntaxNode) {
    if (
      node.type === 'type_identifier' &&
      (node.parent?.type === 'class_declaration' ||
        node.parent?.type === 'abstract_class_declaration')
    )
      return !['exports', 'module'].includes(canonicalTypeScriptName(node.text));
    if (
      node.type !== 'identifier' &&
      node.type !== 'shorthand_property_identifier' &&
      node.type !== 'shorthand_property_identifier_pattern' &&
      node.type !== 'this'
    )
      return true;
    const spelling = canonicalTypeScriptName(node.text);
    switch (spelling) {
      case 'eval':
        return node.parent?.type !== 'call_expression';
      case 'module':
      case 'exports': {
        const declaration = detachWrapperVariable(node, spelling);
        if (declaration !== undefined) return declaration;
        if (isSymbolShadowed(node, spelling, tree.root) || identityComparison(node)) return true;
        return observe(spelling === 'module' ? node.parent : node);
      }
      case 'this':
      case 'arguments':
        return intactReceiver(node);
      default:
        if (
          aliases.has(spelling) &&
          slots.get(spelling)?.id !== node.id &&
          !isCjsPropertyRead(node)
        )
          unsafe.add(spelling);
        return true;
    }
  }

  const complete = tree.nodes.every(intact);
  if (!complete || exportedObject?.mutable) slots.clear();
  if (duplicates) for (const key of duplicates) slots.delete(key);
  for (const [alias, key] of reads) if (unsafe.has(alias)) blocked.add(key);
  invalidateCommonJsCalls(calls, complete, blocked);
  for (const key of blocked) slots.delete(key);
  return { slots, named, unsafe, objectStores, detached };
}

/** Only read wrapper references for the HTTP pre-pass. It has no capture
 * index, and needs no lexical tree, property-owner markers or call sites. */
export function commonJsExportValues(root: SyntaxNode) {
  const nodes = root.descendantsOfType([
    'identifier',
    'type_identifier',
    'shorthand_property_identifier',
    'shorthand_property_identifier_pattern',
    'this',
  ]);
  const { slots, named } = commonJsStores({ root, nodes }, new Set());
  return { slots, named };
}

/** Classes and functions share the same live CommonJS object. Class
 * expressions keep their inner name private, anchored at its original range. */
function publishCjsClassExpressions(
  tree: NamedTree,
  out: CaptureMatch[],
  aliases: ReadonlySet<string>,
  facts: LocalImportFacts,
) {
  const { writtenModuleBindings: written } = facts;
  const { slots, unsafe, objectStores, detached } = commonJsStores(tree, aliases, facts);
  const expressions = new Map<string, string>();
  for (const [key, value] of slots) {
    const name = value?.type === 'class' && value.childForFieldName('name');
    if (name) expressions.set(sourceRangeKey(nodeToCapture('@declaration.name', name).range), key);
  }
  const publications = objectStores && objectPublications(objectStores, slots, written);
  out.forEach((capture, i) => {
    // Retain the USES edge. This registration belongs to one module and
    // cannot provide a candidate for arbitrary receivers in other files.
    const ref = capture['@reference.value-ref'];
    const owner = ref && objectStores?.get(sourceRangeKey(ref.range))?.owner;
    if (owner) {
      out[i] = { ...capture, '@reference.property-owner': owner };
      return;
    }
    if (!detached && cjsExportAssignment(capture)) {
      out[i] = publishCjsCallable(capture, slots);
      return;
    }
    const name = capture['@declaration.name'];
    if (!name || capture['@declaration.is-exported']) return;
    const key = capture['@class.expression'] && expressions.get(sourceRangeKey(name.range));
    const local = canonicalTypeScriptName(name.text);
    const value = slots.get(local);
    // Function-valued variables have a lexical capture and a callable capture.
    // They must agree, including when the value has been replaced.
    const publication = publications?.get(local);
    const names = publication && storedNames(tree.root, name, publication);
    if (names) {
      out[i] = withCjsNames(capture, name, names);
      return;
    }
    if (!key && !capture['@declaration.class'] && value?.type !== 'class') return;
    // Preserve the existing name lookup only for a proven direct local store.
    if (
      !key &&
      !unsafe.has(local) &&
      isStoredIdentifier(value) &&
      canonicalTypeScriptName(value.text) === local
    )
      return;
    out[i] = withCjsNames(capture, name, key ? [key] : []);
  });
}

function hasCjsStore(capture: CaptureMatch) {
  return (
    cjsExportAssignment(capture) ||
    (capture['@reference.property-key']?.text === 'exports' &&
      capture['@reference.property-owner']?.text === 'module')
  );
}

/** Run every CommonJS export-capture synthesis pass for one file. */
export function synthesizeCjsModuleExports(
  tree: NamedTree,
  filePath: string,
  out: CaptureMatch[],
  facts: LocalImportFacts,
): void {
  const { root } = tree;
  const aliases = new Set<string>();
  let hasClass = false;
  let hasCallableExport = false;
  for (const capture of out) {
    if (hasCjsStore(capture)) hasCallableExport = true;
    if (capture['@declaration.class'] && !capture['@declaration.is-exported']) {
      hasClass = true;
      const local = capture['@declaration.name'];
      if (local && !capture['@class.expression']) aliases.add(canonicalTypeScriptName(local.text));
    }
    const alias = capture['@type-binding.member-alias'] && capture['@type-binding.name'];
    if (alias) aliases.add(canonicalTypeScriptName(alias.text));
  }
  if ((hasClass || hasCallableExport || facts.commonJsCalls) && isCommonJsModule(root, filePath))
    publishCjsClassExpressions(tree, out, aliases, facts);
  synthesizeCjsReExports(root, out, facts.validRequireCalls);
  synthesizeCjsDefaultExport(root, filePath, out, facts.wrapperWrites);
}
