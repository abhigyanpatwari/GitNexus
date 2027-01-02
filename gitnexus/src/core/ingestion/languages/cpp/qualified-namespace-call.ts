import type {
  Callsite,
  ParsedFile,
  ReferenceSite,
  ScopeId,
  SymbolDefinition,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import {
  narrowOverloadCandidatesOrUnknown,
  type OverloadNarrowingHookCtx,
} from '../../scope-resolution/passes/overload-narrowing.js';
import { qualifiedDeclarations, splitCppQualifiedCallee } from './inline-namespaces.js';
import { CPP_NARROWING_HOOKS } from './overload-hooks.js';
import { preferCppConstraint } from './constraint-order.js';
import { collapseCppRedeclarations } from './callable-bindings.js';
import { cppArityCompatibility } from './arity.js';
import { cppIncludeClosure } from './include-closure.js';
import type { cppNamespaceAliasCall } from './type-aliases.js';

/** The call targets the body, but a factory's return annotation can depend on
 * names visible only in its header. Use the caller's unique visible declaration
 * for type lookup after proving the candidates denote the same function. */
function visibleReturnDeclaration(
  declarations: readonly SymbolDefinition[],
  selected: SymbolDefinition,
  caller: ScopeId | undefined,
  scopes: ScopeResolutionIndexes,
): SymbolDefinition {
  if (caller === undefined || declarations.length < 2) return selected;
  const file = scopes.scopeTree.getScope(caller)?.filePath;
  if (file === undefined) return selected;
  const visible = cppIncludeClosure(scopes)(file);
  const available = declarations.filter((def) => visible.has(def.filePath));
  return available.length === 1 ? available[0] : selected;
}

type QualifiedCallsite = Callsite &
  Pick<OverloadNarrowingHookCtx, 'argumentTypeClasses'> &
  Partial<Pick<ReferenceSite, 'rawQualifiedName' | 'atRange' | 'callForm'>>;

/** Keep the whole written qualifier when the capture names this member.
 * An explicit template argument list excludes non-template overloads. */
function qualifiedCallSpelling(receiver: string, member: string, raw?: string) {
  const written = raw ? splitCppQualifiedCallee(raw) : undefined;
  if (!written) return { receiver, explicit: false };
  const explicit =
    written.member.startsWith(member) &&
    written.member.slice(member.length).trimStart().startsWith('<');
  return {
    receiver: written.member === member || explicit ? written.receiver : receiver,
    explicit,
  };
}

/** The visible overloads of a namespace member after merging redeclarations. */
export function cppQualifiedNamespaceOverloads(
  receiverName: string,
  memberName: string,
  parsedFiles: readonly ParsedFile[],
  scopes: ScopeResolutionIndexes,
  callsite?: QualifiedCallsite,
  callerScope?: ScopeId,
  lookupAlias?: typeof cppNamespaceAliasCall,
) {
  const { receiver, explicit } = qualifiedCallSpelling(
    receiverName,
    memberName,
    callsite?.rawQualifiedName,
  );
  // Object access and return-type inference share this hook, but only
  // a scope-qualified free call can use a namespace alias as its receiver.
  const alias =
    callerScope !== undefined && callsite?.callForm === 'free'
      ? lookupAlias?.(receiver, memberName, callerScope, scopes, callsite.atRange)
      : undefined;
  if (alias === null) return 'ambiguous';
  const members =
    alias?.declarations ??
    qualifiedDeclarations(receiver, memberName, parsedFiles, scopes, callerScope);
  const declarations = explicit
    ? members.filter((def) => def.templateConstraints || def.typeParameters?.length)
    : members;
  if (declarations.length === 0) return alias ? 'ambiguous' : undefined;
  const caller = callerScope !== undefined ? scopes.scopeTree.getScope(callerScope) : undefined;
  const allHits = collapseCppRedeclarations(
    declarations,
    scopes,
    caller && alias ? { filePath: caller.filePath, position: callsite?.atRange } : caller,
    alias?.visible,
  );
  if (!allHits.length) return 'ambiguous';
  return { overloads: allHits, declarations, viaAlias: alias !== undefined };
}

/** Qualified calls rank viable overloads. Return-type lookup has no argument
 * evidence and can only use a single callable after merging redeclarations. */
export function resolveCppQualifiedNamespaceMember(
  ...lookup: Parameters<typeof cppQualifiedNamespaceOverloads>
): SymbolDefinition | 'ambiguous' | undefined {
  const [, , , scopes, callsite, callerScope] = lookup;
  const found = cppQualifiedNamespaceOverloads(...lookup);
  if (typeof found !== 'object') return found;
  const { overloads, declarations, viaAlias } = found;
  if (!callsite) {
    return overloads.length === 1
      ? visibleReturnDeclaration(declarations, overloads[0], callerScope, scopes)
      : 'ambiguous';
  }
  return narrowQualifiedCall(overloads, callsite, viaAlias);
}

function narrowQualifiedCall(
  allHits: SymbolDefinition[],
  callsite: QualifiedCallsite,
  viaAlias: boolean,
): SymbolDefinition | 'ambiguous' | undefined {
  if (allHits.length === 1) {
    const [target] = allHits;
    if (cppArityCompatibility(target, callsite) === 'incompatible') return undefined;
    // A single visible overload can still reject the arguments of an
    // alias call. Keep the same conversion and constraint checks below.
    if (!viaAlias && !target.templateConstraints) return target;
  }

  // A tie or an unresolved conversion must suppress the qualified fallback.
  // The string argument type can collapse long long to int. Preserve the
  // original argument shape when choosing between visible alias targets
  // or checking a constrained call, as member lookup does.
  const hooks =
    callsite.argumentTypeClasses && (viaAlias || allHits.some((def) => def.templateConstraints))
      ? { ...CPP_NARROWING_HOOKS, argumentTypeClasses: callsite.argumentTypeClasses }
      : CPP_NARROWING_HOOKS;
  const narrowed = narrowOverloadCandidatesOrUnknown(
    allHits,
    callsite.arity,
    callsite.argumentTypes,
    hooks,
  );
  if (narrowed === undefined) return 'ambiguous';
  if (narrowed.length === 1) return narrowed[0];
  if (narrowed.length === 0) return undefined;
  return preferCppConstraint(narrowed, callsite) ?? 'ambiguous';
}
