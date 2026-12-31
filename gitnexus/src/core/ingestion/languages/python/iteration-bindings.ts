/**
 * Types for `for` loop targets. A loop variable holds an item of the iterable,
 * so its type is read off the container's written annotation. Extraction only
 * records which name is iterated: its annotation can live in another file.
 */

import type { ParsedFile, Scope, TypeBindingTakeover, TypeRef } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { resolveCompoundReceiverClass } from '../../scope-resolution/passes/compound-receiver.js';
import { followChainPostFinalize } from '../../scope-resolution/passes/imported-return-types.js';
import { findClassBindingInScope } from '../../scope-resolution/scope/walkers.js';
import type { WorkspaceResolutionIndex } from '../../scope-resolution/workspace-index.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import {
  isPythonMappingContainer,
  pythonIndexedTypeName,
  pythonIterableContainer,
  pythonStandardContainer,
} from './index-declarations.js';
import { PY_NAME, pythonReceiverTypeName, pythonResultType } from './interpret.js';

/** What a loop reads: a container's items (the keys of a mapping), or a mapping's values. */
export type IterationView = 'items' | 'values';

interface IterationIndexes {
  readonly indexes: ScopeResolutionIndexes;
  readonly workspaceIndex: WorkspaceResolutionIndex;
}

const MAPPING_VALUE_VIEWS = new Set(['values', 'items']);

/** Each nested loop, and each member a variable was assigned from, takes one step. */
const MAX_ITERABLE_STEPS = 8;

/**
 * The view the last target of `for ... in <iterable>` reads. `d.values()`, and
 * the second half of the pairs in `d.items()`, are a mapping's values.
 */
export function pythonIterationView(iterable: SyntaxNode): IterationView {
  const callee = iterable.childForFieldName('function');
  if (callee?.text === 'enumerate') {
    const enumerated = iterable.childForFieldName('arguments')?.firstNamedChild;
    return enumerated ? pythonIterationView(enumerated) : 'items';
  }
  const method = callee?.childForFieldName('attribute')?.text;
  return method !== undefined && MAPPING_VALUE_VIEWS.has(method) ? 'values' : 'items';
}

const ITERATED_NAME = /^<(items|values)>\.(.+)$/s;

/**
 * Name a loop target's type before its iterable has one. No declaration can be
 * spelled this way, and the dot keeps the shared chain follow from giving the
 * target the type of the whole container.
 */
export function iteratedTypeName(iterable: string, view: IterationView): string {
  return `<${view}>.${iterable}`;
}

export function isUnresolvedIteration(type: TypeRef): boolean {
  return ITERATED_NAME.test(type.rawName);
}

/** Give each loop target the item type of what it iterates. */
export function populatePythonIterationBindings(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
  { workspaceIndex }: Pick<IterationIndexes, 'workspaceIndex'>,
): void {
  const lookup = { indexes, workspaceIndex };
  for (const file of files) {
    for (const scope of file.scopes) {
      typeScopeIterations(scope, lookup);
      typeTakeoverIterations(scope, lookup);
    }
  }
}

function typeScopeIterations(scope: Scope, lookup: IterationIndexes): void {
  for (const [name, type] of scope.typeBindings) {
    const item = iteratedType(type, lookup);
    if (item !== undefined) (scope.typeBindings as Map<string, TypeRef>).set(name, item);
  }
}

function typeTakeoverIterations(scope: Scope, lookup: IterationIndexes): void {
  for (const takeovers of scope.typeBindingTakeovers?.values() ?? []) {
    for (const [index, takeover] of takeovers.entries()) {
      const item = takeover.type && iteratedType(takeover.type, lookup);
      if (item !== undefined)
        (takeovers as TypeBindingTakeover[])[index] = { ...takeover, type: item };
    }
  }
}

function iteratedType(
  target: TypeRef,
  lookup: IterationIndexes,
  remainingSteps = MAX_ITERABLE_STEPS,
): TypeRef | undefined {
  const [, view, iterable] = ITERATED_NAME.exec(target.rawName) ?? [];
  if (iterable === undefined || remainingSteps === 0) return undefined;
  const container = iterableType({ ...target, rawName: iterable }, lookup, remainingSteps - 1);
  const item = container && pythonItemType(container, view as IterationView, lookup.indexes);
  return item && { ...item, bindingRange: target.bindingRange };
}

/** The annotation behind an iterated name, through aliases, loops and members. */
function iterableType(
  named: TypeRef,
  lookup: IterationIndexes,
  remainingSteps: number,
): TypeRef | undefined {
  const followed = followChainPostFinalize(named, named.declaredAtScope, lookup.indexes);
  if (isUnresolvedIteration(followed)) return iteratedType(followed, lookup, remainingSteps);
  const member = memberType(followed, lookup);
  if (member === undefined || remainingSteps === 0) return followed;
  return iterableType(member, lookup, remainingSteps - 1);
}

const MEMBER_PATH = new RegExp(String.raw`^(.+)\.(${PY_NAME})$`, 'su');

/** The type written for a member that is looped over (`self.jobs`) or that a
 * variable was assigned from (`queue.pending`). */
function memberType(
  path: TypeRef,
  { indexes, workspaceIndex }: IterationIndexes,
): TypeRef | undefined {
  const [, receiver, member] = MEMBER_PATH.exec(path.rawName) ?? [];
  if (receiver === undefined || member === undefined) return undefined;
  const owner = resolveCompoundReceiverClass(
    receiver,
    path.declaredAtScope,
    indexes,
    workspaceIndex,
    {
      constructionSyntax: { bare: true },
      fieldFallback: false,
      lookupPosition: path.lookupPosition,
    },
  );
  if (owner === undefined) return undefined;
  for (const id of [owner.nodeId, ...indexes.methodDispatch.mroFor(owner.nodeId)]) {
    const scope = workspaceIndex.classScopeByDefId.get(id);
    // An override without an annotation hides the type its base declares.
    if (scope?.typeBindings.has(member) || scope?.bindings.has(member))
      return scope.typeBindings.get(member);
  }
  return undefined;
}

/** The type a standard container's annotation gives the values a loop reads from it. */
export function pythonItemType(
  container: TypeRef,
  view: IterationView,
  indexes: ScopeResolutionIndexes,
): TypeRef | undefined {
  const spelling = pythonResultType(container.declaredSpelling ?? container.rawName);
  const name = pythonIndexedTypeName(spelling);
  if (name === undefined) return undefined;
  const standard = iterableContainer(name, container, indexes);
  if (standard === undefined || (view === 'values' && !isPythonMappingContainer(standard)))
    return undefined;
  const typeArguments = typeApplicationArguments(spelling);
  if (typeArguments === undefined || isMixedTuple(standard, typeArguments)) return undefined;
  const written = view === 'values' ? typeArguments.at(-1) : typeArguments[0];
  if (written === undefined) return undefined;
  const rawName = pythonReceiverTypeName(written);
  const { declaredSpelling: _container, ...item } = container;
  return rawName === written
    ? { ...item, rawName }
    : { ...item, rawName, declaredSpelling: written };
}

/**
 * A container imported conditionally (`try: from typing import List`) or through
 * a third-party module keeps its meaning. A project class of that name does not.
 */
function iterableContainer(
  name: string,
  { declaredAtScope: scope, lookupPosition: position }: TypeRef,
  indexes: ScopeResolutionIndexes,
): string | undefined {
  const standard = pythonStandardContainer(name, { indexes, scope, position }, 'iteration');
  if (standard !== undefined) return standard;
  const lookup = { position, purpose: 'type' as const };
  const isProjectClass =
    findClassBindingInScope(scope, name, indexes, undefined, lookup) !== undefined;
  return isProjectClass ? undefined : pythonIterableContainer(name);
}

/** A fixed tuple can yield different types at different positions. */
function isMixedTuple(container: string, typeArguments: readonly string[]): boolean {
  return (
    /(?:^|\.)[Tt]uple$/.test(container) && typeArguments.length > 1 && typeArguments[1] !== '...'
  );
}
