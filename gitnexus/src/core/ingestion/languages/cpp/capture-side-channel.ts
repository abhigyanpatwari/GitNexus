/**
 * C++ capture-time side-channel serialization (#1983).
 *
 * `emitCppScopeCaptures` populates several MODULE-LEVEL maps as a side effect
 * that are NOT part of the returned `ParsedFile`'s scopes/defs:
 *
 *   - `argInfoBySite` / `noAdlSites` / `headerCallbacks` (adl.ts)
 *   - `inlineNamespaceRangesByFile`             (inline-namespaces.ts)
 *   - `fileLocalNames` / `anonymousNamespaceRangesByFile` (file-local-linkage.ts)
 *   - `dependentBasesByFile` / `dependentPackBaseClassesByFile` (two-phase-lookup.ts)
 *   - `capturedByFile`                         (member-lookup.ts)
 *   - `factsByFile` via `cppImplicitObjectFacts` (implicit-object.ts)
 *   - `declarationsByFile`                     (using-bindings.ts)
 *   - `prototypesByFile` / `filesByName`        (unread-prototypes.ts)
 *   - `operatorsByFile`                        (arrow-operators.ts)
 *
 * On the worker path those maps are filled in the WORKER process and lost
 * across the worker→main MessageChannel (and the disk-backed parsedfile-store),
 * because scope-resolution reuses the serialized `ParsedFile` and SKIPS the
 * main-thread re-extraction — the entire point of #1983 is to avoid a
 * main-thread tree-sitter re-parse on huge `.h`/`.cpp` repos (the OOM).
 *
 * This module snapshots the per-file slice of those maps into a plain,
 * JSON-serializable object (carried on `ParsedFile.captureSideChannel`) and
 * restores it on the main thread WITHOUT any parse. It is the data-only
 * replacement for the removed re-parse `replayCaptureSideChannel` hook.
 *
 * The derived state each `populateOwners` / `populateWorkspaceOwners` pass
 * builds (resolved scope-id Sets, `dependentBaseNodeIds`, etc.) is recomputed
 * on the main thread from these restored capture-time maps, so only the
 * capture-time maps need to cross the boundary.
 */

import type { ParsedFile } from 'gitnexus-shared';
import {
  cppImplicitObjectFacts,
  setCppImplicitObjects,
  type CppImplicitObjectFacts,
} from './implicit-object.js';
import { cppIndexDeclarations, type CppIndexDeclaration } from './index-declarations.js';
import { cppIndexSpecializations, type CppIndexSpecialization } from './index-operand.js';
import { collectCppUsingDeclarations, type CppUsingDeclaration } from './using-bindings.js';
import { collectCppAdlSideChannel, applyCppAdlSideChannel, type CppAdlSideChannel } from './adl.js';
import {
  collectCppInlineNamespaceSideChannel,
  applyCppInlineNamespaceSideChannel,
} from './inline-namespaces.js';
import {
  collectCppFileLocalSideChannel,
  applyCppFileLocalSideChannel,
  type CppFileLocalSideChannel,
} from './file-local-linkage.js';
import {
  collectCppTwoPhaseSideChannel,
  applyCppTwoPhaseSideChannel,
  type CppTwoPhaseSideChannel,
} from './two-phase-lookup.js';
import {
  applyCppMemberLookupSideChannel,
  collectCppMemberLookupSideChannel,
  type CppMemberLookupSideChannel,
} from './member-lookup.js';
import {
  applyCppCtadSideChannel,
  collectCppCtadSideChannel,
  type CppCtadSideChannel,
} from './ctad.js';
import {
  cppArrowOperatorFacts,
  setCppArrowOperators,
  type CppArrowOperators,
} from './arrow-operators.js';
import {
  type CppUnreadPrototype,
  cppUnreadPrototypes,
  setCppUnreadPrototypes,
} from './unread-prototypes.js';

/**
 * Plain JSON-serializable composite of every C++ capture-time side-channel
 * slice for one file. Carried opaquely on `ParsedFile.captureSideChannel`.
 */
export interface CppCaptureSideChannel {
  /**
   * Discriminant tag — the single generic `ParsedFile.captureSideChannel`
   * field is shared with C (`{ kind: 'c' }`) and Kotlin (`{ kind: 'kotlin' }`).
   * `applyCppCaptureSideChannel` checks this first so a foreign-language
   * payload reaching the C++ apply (or vice-versa) is cleanly ignored. In
   * practice apply only runs for the matching provider (one language per file),
   * but the tag makes it robust and consistent with the C/Kotlin snapshots.
   */
  readonly kind: 'cpp';
  readonly adl: CppAdlSideChannel;
  /** Inline-namespace source-range keys recorded for this file. */
  readonly inlineNamespaceRanges: readonly string[];
  readonly fileLocal: CppFileLocalSideChannel;
  readonly twoPhase: CppTwoPhaseSideChannel;
  readonly memberLookup: CppMemberLookupSideChannel;
  readonly implicitObjects?: CppImplicitObjectFacts;
  readonly usingDeclarations?: readonly CppUsingDeclaration[];
  readonly indexDeclarations?: readonly CppIndexDeclaration[];
  readonly indexSpecializations?: readonly CppIndexSpecialization[];
  readonly ctad?: CppCtadSideChannel;
  readonly unreadPrototypes?: readonly CppUnreadPrototype[];
  readonly arrowOperators?: CppArrowOperators;
}

/**
 * `LanguageProvider.collectCaptureSideChannel` implementation for C++.
 * Returns `undefined` when this file recorded no side-channel state at all, so
 * the produced `ParsedFile` carries the field only when there's data to ship.
 */
export function collectCppCaptureSideChannel(filePath: string): CppCaptureSideChannel | undefined {
  const adl = collectCppAdlSideChannel(filePath);
  const inlineNamespaceRanges = collectCppInlineNamespaceSideChannel(filePath);
  const fileLocal = collectCppFileLocalSideChannel(filePath);
  const twoPhase = collectCppTwoPhaseSideChannel(filePath);
  const memberLookup = collectCppMemberLookupSideChannel(filePath);
  const implicitObjects = cppImplicitObjectFacts(filePath);
  const usingDeclarations = collectCppUsingDeclarations(filePath);
  const indexDeclarations = cppIndexDeclarations(filePath);
  const indexSpecializations = cppIndexSpecializations(filePath);
  const ctad = collectCppCtadSideChannel(filePath);
  const unreadPrototypes = cppUnreadPrototypes(filePath);
  const arrowOperators = cppArrowOperatorFacts(filePath);
  const hasCtad =
    ctad.sites.length > 0 || ctad.classShapes.length > 0 || ctad.deductionGuides.length > 0;

  const isEmpty =
    !adl.callbacks &&
    adl.argInfoBySite.length === 0 &&
    adl.noAdlSites.length === 0 &&
    inlineNamespaceRanges.length === 0 &&
    fileLocal.fileLocalNames.length === 0 &&
    fileLocal.anonymousNamespaceRanges.length === 0 &&
    twoPhase.dependentBases.length === 0 &&
    twoPhase.dependentPackBaseClasses.length === 0 &&
    memberLookup.baseEdges.length === 0 &&
    memberLookup.memberUsings.length === 0 &&
    !memberLookup.typeNames?.length &&
    !memberLookup.classFriends?.length &&
    !memberLookup.constants?.length &&
    usingDeclarations.length + indexSpecializations.length + indexDeclarations.length === 0 &&
    implicitObjects === undefined &&
    unreadPrototypes.length === 0 &&
    arrowOperators === undefined &&
    !hasCtad;
  if (isEmpty) return undefined;

  return {
    kind: 'cpp',
    adl,
    inlineNamespaceRanges,
    fileLocal,
    twoPhase,
    memberLookup,
    ...(implicitObjects && { implicitObjects }),
    usingDeclarations,
    ...(indexDeclarations.length ? { indexDeclarations } : {}),
    ...(indexSpecializations.length ? { indexSpecializations } : {}),
    ...(hasCtad ? { ctad } : {}),
    ...(unreadPrototypes.length ? { unreadPrototypes } : {}),
    ...(arrowOperators ? { arrowOperators } : {}),
  };
}

/**
 * `ScopeResolver.applyCaptureSideChannel` implementation for C++. Reads the
 * worker-serialized snapshot from `parsed.captureSideChannel` and writes it
 * back into the module-level maps. Tolerant of `undefined` (file carried no
 * data) and of an unexpected shape (defensive — never throws on a malformed
 * snapshot). Does NO tree-sitter parse.
 */
export function applyCppCaptureSideChannel(parsed: ParsedFile): void {
  const data = parsed.captureSideChannel as CppCaptureSideChannel | undefined;
  if (data === undefined || data === null || typeof data !== 'object') return;
  // Discriminant guard — the generic `captureSideChannel` field is shared
  // with C (`{ kind: 'c' }`) and Kotlin (`{ kind: 'kotlin' }`); cleanly
  // ignore a non-C++ payload rather than mis-applying it.
  if (data.kind !== 'cpp') return;
  setCppImplicitObjects(parsed.filePath, data.implicitObjects);
  if (data.adl !== undefined) applyCppAdlSideChannel(parsed.filePath, data.adl);
  if (data.inlineNamespaceRanges !== undefined) {
    applyCppInlineNamespaceSideChannel(parsed.filePath, data.inlineNamespaceRanges);
  }
  if (data.fileLocal !== undefined) applyCppFileLocalSideChannel(parsed.filePath, data.fileLocal);
  if (data.twoPhase !== undefined) applyCppTwoPhaseSideChannel(parsed.filePath, data.twoPhase);
  applyCppMemberLookupSideChannel(parsed.filePath, data.memberLookup);
  applyCppCtadSideChannel(parsed.filePath, data.ctad);
  setCppUnreadPrototypes(parsed.filePath, data.unreadPrototypes);
  setCppArrowOperators(parsed.filePath, data.arrowOperators);
}
