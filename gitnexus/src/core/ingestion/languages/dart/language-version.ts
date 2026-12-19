import type { ParsedFile, Range } from 'gitnexus-shared';
import { nodeToCapture, sourceRangeKey, type SyntaxNode } from '../../utils/ast-helpers.js';
import { dartPartDirectives, type DartPartDirectives } from './library-parts.js';

/** A null check on the list and a check on its selected element are independent. */
export interface DartIndexGuards {
  readonly container: boolean;
  readonly element: boolean;
  readonly key?: boolean;
  readonly precedingContainers?: boolean;
}

/** Per-tree facts collected during capture and shared with the resolver. */
interface DartLanguageVersionState {
  readonly override?: string;
  readonly partDirectives?: DartPartDirectives;
  readonly wildcards: boolean;
  /** A `_` binder asked and no file override answered: the capture depends on
   * the language version supplied by the caller. */
  packageSensitive: boolean;
  indexedCalls?: Record<string, { name: string; range: Range }>;
  /** A legacy true guarded only the element. */
  guardedIndexes?: Record<string, DartIndexGuards | true>;
}

const stateByTree = new WeakMap<object, DartLanguageVersionState>();

/** The most recent capture. One slot, so direct emitter callers that never
 * collect a side channel (benchmarks, tests) retain nothing per file. */
let latestCapture: { readonly filePath: string; readonly state: DartLanguageVersionState } | null =
  null;

/** Plain data carried on `ParsedFile.captureSideChannel`. */
export interface DartCaptureSideChannel {
  readonly kind: 'dart';
  readonly partDirectives?: DartPartDirectives;
  /** Explicit file version survives package changes and cached resolution. */
  readonly languageVersionOverride?: string;
  readonly packageLanguageVersionSensitive?: true;
  readonly indexedCalls?: DartLanguageVersionState['indexedCalls'];
  readonly guardedIndexes?: DartLanguageVersionState['guardedIndexes'];
}

export function recordDartGuardedIndex(consumer: SyntaxNode, facts: DartIndexGuards): void {
  const state = stateByTree.get(consumer.tree);
  if (!state) return;
  const guards = (state.guardedIndexes ??= {});
  guards[sourceRangeKey(nodeToCapture('@reference.name', consumer).range)] = facts;
}

export function recordDartIndexedCall(consumer: SyntaxNode, head: SyntaxNode): void {
  const state = stateByTree.get(consumer.tree);
  if (!state) return;
  const calls = (state.indexedCalls ??= {});
  const key = sourceRangeKey(nodeToCapture('@reference.name', consumer).range);
  calls[key] = { name: head.text, range: nodeToCapture('@reference.name', head).range };
}

/** `_` declares a parameter or local before Dart 3.7 and nothing from 3.7 on. */
export function dartLanguageVersionHasWildcardVariables(major: number, minor: number): boolean {
  return major > 3 || (major === 3 && minor >= 7);
}

/** The same question for a `major.minor` string; a missing part reads as 3.7. */
export function dartVersionHasWildcardVariables(version: string): boolean {
  const [major = 3, minor = 7] = version.split('.').map(Number);
  return dartLanguageVersionHasWildcardVariables(major, minor);
}

function leadingVersion(root: SyntaxNode): string | undefined {
  for (let node = root.firstNamedChild; node; node = node.nextNamedSibling) {
    if (node.type === 'script_tag') continue;
    if (node.type !== 'comment' && node.type !== 'documentation_comment') break;
    const version = /^\/\/\s*@dart\s*=\s*(\d+\.\d+)\s*$/.exec(node.text);
    if (version) return version[1];
  }
}

function versionState(root: SyntaxNode, version: string): DartLanguageVersionState {
  const override = leadingVersion(root);
  return {
    override,
    partDirectives: dartPartDirectives(root),
    wildcards: dartVersionHasWildcardVariables(override ?? version),
    packageSensitive: false,
  };
}

export function setDartDefaultLanguageVersion(
  node: SyntaxNode,
  version: string,
  filePath?: string,
): void {
  const state = versionState(node, version);
  stateByTree.set(node.tree, state);
  latestCapture = filePath === undefined ? null : { filePath, state };
}

/** The capture grammar targets Dart 3.7+. A leading language-version override
 * preserves older `_` parameter/local semantics. Patterns always remain wildcards.
 *
 * Callers ask only for a non-pattern binder named `_`, so the first question
 * is also the record that this file has a version-sensitive binder.
 */
export function dartUsesWildcardVariables(node: SyntaxNode): boolean {
  const tree = node.tree;
  let state = stateByTree.get(tree);
  if (state === undefined) {
    state = versionState(tree.rootNode, '3.7');
    stateByTree.set(tree, state);
  }
  state.packageSensitive = state.override === undefined;
  return state.wildcards;
}

/** Worker-side snapshot for `LanguageProvider.collectCaptureSideChannel`:
 * called immediately after the capture of `filePath`. */
export function collectDartCaptureSideChannel(
  filePath: string,
): DartCaptureSideChannel | undefined {
  if (latestCapture?.filePath !== filePath) return undefined;
  const { override, packageSensitive, indexedCalls, guardedIndexes, partDirectives } =
    latestCapture.state;
  if (!override && !packageSensitive && !indexedCalls && !guardedIndexes && !partDirectives)
    return undefined;
  return {
    kind: 'dart',
    ...(partDirectives && { partDirectives }),
    ...(override && { languageVersionOverride: override }),
    ...(packageSensitive && { packageLanguageVersionSensitive: true }),
    ...(indexedCalls && { indexedCalls }),
    ...(guardedIndexes && { guardedIndexes }),
  };
}

/** Whether a reused `ParsedFile` must be captured again when its package
 * selects a language version other than the capture default. An absent record
 * is unknown, so it is answered conservatively. */
export function dartCaptureDependsOnPackageLanguageVersion(
  parsed: ParsedFile | undefined,
): boolean {
  if (parsed === undefined) return true;
  const payload: unknown = parsed.captureSideChannel;
  return (
    typeof payload === 'object' &&
    payload !== null &&
    (payload as Partial<DartCaptureSideChannel>).kind === 'dart' &&
    (payload as Partial<DartCaptureSideChannel>).packageLanguageVersionSensitive === true
  );
}
