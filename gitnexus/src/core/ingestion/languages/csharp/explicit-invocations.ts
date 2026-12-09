import { buildPositionIndex, type Capture, type ParsedFile } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { resolveCallerGraphId } from '../../scope-resolution/graph-bridge/ids.js';
import type { GraphNodeLookup } from '../../scope-resolution/graph-bridge/node-lookup.js';
import type { ResolutionOutcomeRecorder } from '../../scope-resolution/resolution-outcome.js';
import { sourceRangeKey, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';

export interface ExplicitInvocationFacts {
  explicitInvocations?: Capture[];
}

/** A generic name can be a type, the receiver, or the invoked method. Only
 * the last of these has a type argument list that constrains overload lookup. */
export function captureExplicitInvocation(node: SyntaxNode, facts: ExplicitInvocationFacts): void {
  const parent = node.parent;
  let callee = node;
  if (
    parent?.type === 'member_access_expression' &&
    parent.childForFieldName('name')?.id === node.id
  )
    callee = parent;
  else if (
    parent?.type === 'member_binding_expression' &&
    parent.parent?.type === 'conditional_access_expression'
  )
    callee = parent.parent;
  const invocation = callee.parent;
  const name = node.firstNamedChild;
  if (
    invocation?.type !== 'invocation_expression' ||
    invocation.childForFieldName('function')?.id !== callee.id ||
    name?.type !== 'identifier'
  )
    return;
  facts.explicitInvocations ??= [];
  facts.explicitInvocations.push(
    syntheticCapture('@reference.call.explicit', invocation, name.text),
  );
}

/** The ordinary resolver does not instantiate explicit method arguments.
 * Erasing them can select a non-generic method or overlook a constraint. */
export function reportExplicitInvocations(
  files: readonly ParsedFile[],
  scopes: ScopeResolutionIndexes,
  lookup: GraphNodeLookup,
  report?: ResolutionOutcomeRecorder,
): void {
  if (!report) return;
  for (const file of files) {
    const calls = (file.captureSideChannel as ExplicitInvocationFacts | undefined)
      ?.explicitInvocations;
    if (!calls?.length) continue;
    const positions = buildPositionIndex(file.scopes);
    const captured = new Set(
      file.referenceSites
        .filter((site) => site.kind === 'call')
        .map((site) => sourceRangeKey(site.atRange)),
    );
    for (const { text: name, range } of calls) {
      if (captured.has(sourceRangeKey(range))) continue;
      const scope = positions.atPosition(file.filePath, range.startLine, range.startCol);
      report({
        kind: 'suppressed',
        reason: 'overload-unknown',
        detail: 'csharp-explicit-type-arguments',
        candidateIds: [],
        callerId: scope && resolveCallerGraphId(scope, scopes, lookup, range),
        filePath: file.filePath,
        name,
        range,
        siteKind: 'call',
        phase: 'provider',
      });
    }
  }
}
