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

type Name = Extract<Value, { kind: 'name' }>;
const mutators = new Set(['setattr', 'delattr']);

export interface CleanupWrites {
  writes: { method: string; receiver: Value; callee?: Name }[];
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

/** A syntax prefilter keeps ordinary calls out of the durable side channel.
 * Lexical lookup below decides whether a candidate actually denotes the builtin. */
function mutationNames(bindings: readonly SyntaxNode[]): Set<string> {
  const names = new Set(mutators);
  const aliases = new Map<string, string[]>();
  for (const node of bindings) {
    if (node.type === 'aliased_import') {
      const imported = node.childForFieldName('name');
      const alias = node.childForFieldName('alias');
      if (alias && imported && mutators.has(imported.text)) names.add(alias.text);
      continue;
    }
    const name = node.childForFieldName('left');
    if (name?.type !== 'identifier') continue;
    const rhs = node.childForFieldName('right');
    if (rhs?.type === 'attribute') {
      const member = rhs.childForFieldName('attribute');
      if (member && mutators.has(member.text)) names.add(name.text);
    } else if (rhs?.type === 'identifier') {
      const existing = aliases.get(rhs.text);
      if (existing) existing.push(name.text);
      else aliases.set(rhs.text, [name.text]);
    }
  }
  // Set iteration also visits newly inserted alias names, once each.
  for (const name of names) {
    for (const alias of aliases.get(name) ?? []) names.add(alias);
  }
  return names;
}

/** Preserve the receiver expression. A spelling alone cannot identify the
 * class a write changes, and a write through opaque code can reach any owner. */
export function pythonCleanupWrites(root: SyntaxNode): CleanupWrites | undefined {
  const writes: CleanupWrites['writes'] = [];
  const bindings = root.descendantsOfType(['aliased_import', 'assignment']);
  const names = mutationNames(bindings);
  function record(receiver: SyntaxNode | null, attribute: string | undefined, callee?: Name) {
    const method = attribute === undefined || special.has(attribute) ? '*' : attribute;
    if (method === '*' || method === 'close' || method === 'aclose')
      writes.push({ method, receiver: value(receiver), ...(callee && { callee }) });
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
    const callee = value(node.childForFieldName('function'));
    if (
      callee.kind !== 'name' ||
      !(callee.member ? mutators.has(callee.member) : names.has(callee.name))
    )
      continue;
    const args =
      node.childForFieldName('arguments')?.namedChildren.filter((arg) => arg.type !== 'comment') ??
      [];
    // A splat can supply the object or the attribute name at runtime. Keep the
    // write and leave each argument the syntax cannot place unknown.
    const splat = args.findIndex(
      (arg) => arg.type === 'list_splat' || arg.type === 'dictionary_splat',
    );
    if (splat === 0) record(null, undefined, callee);
    else if (splat === 1) record(args[0] ?? null, undefined, callee);
    else if (args[0] && args[1]) record(args[0], pythonStringLiteral(args[1]), callee);
  }
  if (!writes.length) return;
  const assignments: CleanupWrites['assignments'] = [];
  for (const assignment of bindings) {
    if (assignment.type !== 'assignment') continue;
    const name = assignment.childForFieldName('left');
    if (name?.type !== 'identifier') continue;
    const rhs = value(assignment.childForFieldName('right'));
    if (rhs.kind !== 'unknown')
      assignments.push({ declarationRange: span(assignment), value: rhs });
  }
  return { writes, assignments };
}

/** Move every recorded range, e.g. from an extracted notebook buffer to the
 * file's own lines, so lexical lookup sees the same positions as the scopes. */
export function mapCleanupWrites(
  writes: CleanupWrites,
  map: (range: Range) => Range,
): CleanupWrites {
  const move = (item: Value): Value =>
    item.kind === 'unknown'
      ? item
      : item.kind === 'next'
        ? { ...item, range: map(item.range), iterator: move(item.iterator) }
        : { ...item, range: map(item.range) };
  return {
    writes: writes.writes.map((write) => ({
      ...write,
      receiver: move(write.receiver),
      ...(write.callee && { callee: { ...write.callee, range: map(write.callee.range) } }),
    })),
    assignments: writes.assignments.map((assignment) => ({
      declarationRange: map(assignment.declarationRange),
      value: move(assignment.value),
    })),
  };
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
  // Builtins come from the interpreter and have no in-project definition.
  // Match the selected lexical import to its parsed provenance by exact span.
  const builtinImports = new Map<string, string>();
  for (const imp of file.parsedImports) {
    if (imp.targetRaw !== 'builtins' || !imp.atRange) continue;
    if (
      imp.kind === 'namespace' ||
      ((imp.kind === 'alias' || imp.kind === 'named') && mutators.has(imp.importedName))
    ) {
      builtinImports.set(imp.localName + '\0' + sourceRangeKey(imp.atRange), imp.importedName);
    }
  }
  function isMutationBuiltin(start: Name): boolean {
    let current = start;
    let member = start.member;
    const seen = new Set<Name>();
    while (!seen.has(current)) {
      seen.add(current);
      const position = current.range;
      const scope = positions.atPosition(file.filePath, position.startLine, position.startCol);
      if (!scope) return false;
      const claim = lookupNameClaim(scope, current.name, indexes, { position, purpose: 'value' });
      if (claim.status === 'absent') return !member && mutators.has(current.name);
      const selected = claim.claims.length === 1 ? claim.claims[0] : undefined;
      if (!selected || claim.scope?.filePath !== file.filePath) return false;
      const key = sourceRangeKey(selected.range);
      if (selected.kind === 'import') {
        const imported = builtinImports.get(current.name + '\0' + key);
        return member
          ? imported === 'builtins' && mutators.has(member)
          : imported !== undefined && mutators.has(imported);
      }
      const rhs = assignments.get(key);
      if (rhs?.kind !== 'name' || (member && rhs.member)) return false;
      member ??= rhs.member;
      current = rhs;
    }
    return false;
  }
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
  return writes.writes
    .filter((w) => !w.callee || isMutationBuiltin(w.callee))
    .map((w) => ({ method: w.method, receiver: resolve(w.receiver) }));
}
