import {
  buildPositionIndex,
  type ParsedFile,
  type Range,
  type SymbolDefinition,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import { sourceRangeKey, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { pythonAttributeAccessKinds } from './attribute-references.js';
import { pythonStringLiteral } from './string-literal.js';

type Value =
  | { kind: 'name'; name: string; range: Range; member?: string }
  | { kind: 'call'; range: Range }
  | { kind: 'next'; range: Range; iterator: Value }
  | { kind: 'unknown' };

export interface CleanupWrites {
  writes: { method: string; receiver: Value }[];
  assignments: { declarationRange: Range; value: Value }[];
}

const span = (node: SyntaxNode) => syntheticCapture('', node, '').range;
const special = new Set([
  '__bases__',
  '__class__',
  '__dict__',
  '__init__',
  '__new__',
  '__getattr__',
  '__getattribute__',
  '__setattr__',
]);

function value(node: SyntaxNode | null): Value {
  if (node?.type === 'identifier') return { kind: 'name', name: node.text, range: span(node) };
  if (node?.type === 'attribute') {
    const object = node.childForFieldName('object');
    const member = node.childForFieldName('attribute');
    if (object?.type === 'identifier' && member)
      return { kind: 'name', name: object.text, range: span(object), member: member.text };
  }
  if (node?.type === 'call') {
    const fn = node.childForFieldName('function');
    const args = node.childForFieldName('arguments');
    if (fn?.type === 'identifier' && fn.text === 'next' && args?.namedChildCount === 1) {
      const iterator = args.firstNamedChild;
      if (iterator?.type === 'identifier')
        return { kind: 'next', range: span(fn), iterator: value(iterator) };
      if (iterator?.type === 'call')
        return { kind: 'next', range: span(fn), iterator: { kind: 'call', range: span(iterator) } };
    }
    return { kind: 'call', range: span(node) };
  }
  return { kind: 'unknown' };
}

/** Preserve the receiver expression. A spelling alone cannot identify the
 * class a write changes, and a write through opaque code can reach any owner. */
export function pythonCleanupWrites(root: SyntaxNode): CleanupWrites | undefined {
  const writes: CleanupWrites['writes'] = [];
  function record(receiver: SyntaxNode | null, attribute: string | undefined) {
    const method = attribute === undefined || special.has(attribute) ? '*' : attribute;
    if (method === '*' || method === 'close' || method === 'aclose')
      writes.push({ method, receiver: value(receiver) });
  }
  for (const node of root.descendantsOfType(['attribute', 'call'])) {
    if (node.type === 'attribute') {
      const member = node.childForFieldName('attribute')?.text;
      if (
        (member === 'close' || member === 'aclose' || (member && special.has(member))) &&
        pythonAttributeAccessKinds(node).includes('write')
      )
        record(node.childForFieldName('object'), member);
      continue;
    }
    const fn = node.childForFieldName('function');
    if (fn?.type !== 'identifier' || (fn.text !== 'setattr' && fn.text !== 'delattr')) continue;
    const args = node
      .childForFieldName('arguments')
      ?.namedChildren.filter((arg) => arg.type !== 'comment');
    if (args?.[0] && args[1]) record(args[0], pythonStringLiteral(args[1]));
  }
  if (!writes.length) return;
  const assignments: CleanupWrites['assignments'] = [];
  for (const assignment of root.descendantsOfType('assignment')) {
    const name = assignment.childForFieldName('left');
    if (name?.type !== 'identifier') continue;
    const rhs = value(assignment.childForFieldName('right'));
    if (rhs.kind !== 'unknown')
      assignments.push({ declarationRange: span(assignment), value: rhs });
  }
  return { writes, assignments };
}

export function* cleanupWriteCalls(writes: CleanupWrites): Iterable<Range> {
  for (const item of [
    ...writes.assignments.map((a) => a.value),
    ...writes.writes.map((w) => w.receiver),
  ]) {
    const v = item.kind === 'next' ? item.iterator : item;
    if (v.kind === 'call') yield v.range;
  }
}

/** Resolve a write to its class or to the generator that yielded this instance.
 * Missing, ambiguous and cyclic bindings retain an unknown receiver. */
export function cleanupWriteTargets(
  file: ParsedFile,
  writes: CleanupWrites,
  indexes: ScopeResolutionIndexes,
  targetAt: (range: Range) => SymbolDefinition | null | undefined,
) {
  const positions = buildPositionIndex(file.scopes);
  const assignments = new Map(
    writes.assignments.map((a) => [sourceRangeKey(a.declarationRange), a.value]),
  );
  function resolve(start: Value): SymbolDefinition | undefined {
    let current = start;
    let yielded = false;
    const visited = new Set<Value>();
    while (current.kind !== 'unknown' && !visited.has(current)) {
      visited.add(current);
      if (current.kind === 'call') {
        const target = targetAt(current.range);
        return target?.type === (yielded ? 'Function' : 'Class') ? target : undefined;
      }
      const position = current.range;
      const scope = positions.atPosition(file.filePath, position.startLine, position.startCol);
      if (!scope) return;
      if (current.kind === 'next') {
        if (
          yielded ||
          lookupNameClaim(scope, 'next', indexes, { position, purpose: 'value' }).status !==
            'absent'
        )
          return;
        yielded = true;
        current = current.iterator;
        continue;
      }
      const claim = lookupNameClaim(scope, current.name, indexes, { position, purpose: 'value' });
      if (claim.status !== 'resolved') return;
      if (current.member) {
        const namespaces = claim.imports;
        if (
          yielded ||
          namespaces.length !== 1 ||
          namespaces[0]!.kind !== 'namespace' ||
          !namespaces[0]!.targetModuleScope
        )
          return;
        const targets = lookupNameClaim(
          namespaces[0]!.targetModuleScope!,
          current.member,
          indexes,
          { purpose: 'value' },
        ).bindings;
        const first = targets[0]?.def;
        return first?.type === 'Class' && targets.every((b) => b.def.nodeId === first.nodeId)
          ? first
          : undefined;
      }
      const binding = claim.bindings[0]?.def;
      if (
        binding?.type === 'Class' &&
        !yielded &&
        claim.bindings.every((b) => b.def.nodeId === binding.nodeId)
      )
        return binding;
      const local =
        claim.claims.length === 1 && claim.scope?.filePath === file.filePath
          ? claim.claims[0]
          : undefined;
      const rhs = local && assignments.get(sourceRangeKey(local.range));
      if (!rhs) return;
      current = rhs;
    }
  }
  return writes.writes.map((w) => ({ method: w.method, receiver: resolve(w.receiver) }));
}
