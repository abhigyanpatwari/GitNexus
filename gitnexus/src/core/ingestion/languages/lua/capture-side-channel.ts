/**
 * Lua capture-time side channel — heritage pairs collected in the parse worker
 * (where the tree-sitter AST is live) and snapshotted onto
 * `ParsedFile.captureSideChannel` so the main-thread `emitLuaHeritageEdges`
 * hook emits EXTENDS + HAS_METHOD edges WITHOUT re-reading or re-parsing the
 * file (the #1983 no-main-thread-re-parse contract).
 *
 * Mirrors `languages/java/capture-side-channel.ts` and the C/CPP equivalents:
 * `emitScopeCaptures` populates this map as a side effect, then
 * `LanguageProvider.collectCaptureSideChannel` snapshots it per file.
 */
export interface LuaExtendsPair {
  /** Child class name (delimiters stripped from the `class("Name", ...)` string arg). */
  readonly child: string;
  /**
   * Parent class reference from the 2nd arg: a bare identifier (`Parent`) or a
   * dotted module field (`Base.Animal`, stored as `module.field`).
   */
  readonly parent: string;
}

export interface LuaMethodOwnerPair {
  /** Receiver/table identifier — the class that owns the method. */
  readonly owner: string;
  readonly method: string;
  /** 0-based row of the `function_definition_statement` (for Method node lookup). */
  readonly defRow: number;
  /** 0-based column of the method declaration node (disambiguates same-line methods). */
  readonly defCol?: number;
  /** 0-based inclusive end row of the function definition (fallback node range). */
  readonly defEndRow: number;
}

export interface LuaReturnedField {
  readonly exportName: string;
  readonly localName: string;
}

export interface LuaCallableAlias {
  readonly destination: string;
  readonly source: string;
}

export interface LuaCaptureSideChannel {
  readonly kind: 'lua';
  readonly extendsPairs: readonly LuaExtendsPair[];
  readonly methodOwners: readonly LuaMethodOwnerPair[];
  /** Bare class names returned directly by the module (for middleclass EXTENDS). */
  readonly returnedNames: readonly string[];
  /** All bare identifiers returned directly by the module (e.g. `return M`). */
  readonly returnedValues: readonly string[];
  /** Static fields returned from a table literal, e.g. `{ Animal = Animal }`. */
  readonly returnedFields: readonly LuaReturnedField[];
  /** Module-level static callable aliases, e.g. `local f = util.answer`. */
  readonly callableAliases: readonly LuaCallableAlias[];
}

const _facts = new Map<string, LuaCaptureSideChannel>();

/** Populate from `emitLuaScopeCaptures` (worker). Overwrites per file per run. */
export function setLuaHeritageFacts(filePath: string, facts: LuaCaptureSideChannel): void {
  _facts.set(filePath, facts);
}

/** Snapshot and drain hook for `LanguageProvider.collectCaptureSideChannel`. */
export function collectLuaCaptureSideChannel(filePath: string): LuaCaptureSideChannel | undefined {
  const facts = _facts.get(filePath);
  _facts.delete(filePath);
  return facts;
}

/** Clear facts retained by a prior workspace pass in a long-lived process. */
export function clearLuaHeritageFacts(): void {
  _facts.clear();
}

/** Drop this file's facts so a re-capture that produces no heritage (the file
 *  lost its middleclass class between passes) does not leave stale EXTENDS /
 *  HAS_METHOD facts for `collectLuaCaptureSideChannel` to snapshot. */
export function clearLuaHeritageFactsForFile(filePath: string): void {
  _facts.delete(filePath);
}
