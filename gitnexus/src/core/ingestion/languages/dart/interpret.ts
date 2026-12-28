/**
 * Dart `CaptureMatch` → semantic-shape interpreters.
 *
 *   - `interpretDartImport`  — `@import.source` → a whole-library
 *     `ParsedImport` (Dart `import`/`export` bring every public top-level
 *     symbol of the target into scope — whole-library / wildcard-leaf semantics).
 *     `@import.heritage` markers (synthesized by `captures.ts` for
 *     `implements`/`with` clauses) become side-effect imports carrying a
 *     `__heritage__:` payload that `emitDartHeritageEdges` consumes; they
 *     never produce a real IMPORTS edge (`resolveDartImportTarget` returns
 *     `null` for them).
 *   - `interpretDartTypeBinding` — `@type-binding.*` → a `ParsedTypeBinding`,
 *     normalizing the Dart type while preserving `List<X>` until an index
 *     operation selects the element type.
 */

import { importNameFiltersAllow } from 'gitnexus-shared';
import type {
  CaptureMatch,
  ImportEdge,
  NameClaimResult,
  ParsedImport,
  ParsedTypeBinding,
  ReferenceSite,
  SymbolDefinition,
  TypeRef,
  SourcePosition,
} from 'gitnexus-shared';
import { dartNominalType } from './nullable-heritage.js';
import {
  dartTypeExcludesNull,
  invalidDartListIndex,
  listType,
  nonIntegerIndexShape,
} from './built-ins.js';
import type { DartIndexGuards } from './language-version.js';
import { HERITAGE_MARKER_PREFIX } from '../../utils/heritage-marker.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { decodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import { indexAccessRoute } from '../../scope-resolution/passes/index-access.js';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { lookupNameClaim } from '../../scope-resolution/scope/walkers.js';

/** Marker prefix carried on a side-effect `ParsedImport.targetRaw` for
 *  `implements`/`with` heritage, consumed by `emitDartHeritageEdges`. Aliased to
 *  the shared codec prefix (#1994) so the Dart wire prefix has a single source of
 *  truth and cannot desync from `encodeMarker`/`decodeMarker`. */
export const DART_HERITAGE_PREFIX = HERITAGE_MARKER_PREFIX;

/** Dart import URIs may prefix the opening quote with the raw string marker. */
export function stripQuotes(s: string): string {
  return s.replace(/^r?['"]|['"]$/g, '');
}

export function interpretDartImport(captures: CaptureMatch): ParsedImport | null {
  const heritageCap = captures['@import.heritage'];
  if (heritageCap !== undefined) {
    return { kind: 'side-effect', targetRaw: heritageCap.text };
  }

  const sourceCap = captures['@import.source'];
  if (sourceCap === undefined) return null;
  const raw = stripQuotes(sourceCap.text);
  const metadata = {
    ...(captures['@import.exports-only'] === undefined ? {} : { exportsOnly: true }),
    ...(captures['@import.name-filters'] === undefined
      ? {}
      : {
          nameFilters: JSON.parse(captures['@import.name-filters'].text) as NonNullable<
            ParsedImport['nameFilters']
          >,
        }),
  };
  const alias = captures['@import.alias'];
  if (alias !== undefined) {
    return {
      kind: 'namespace',
      targetRaw: raw,
      localName: alias.text,
      importedName: raw,
      explicitAlias: true,
      ...metadata,
    };
  }
  // Dart `import '...'` brings every name of the target library's public
  // export namespace directly into scope (no prefix) — wildcard semantics. The
  // statement stays ONE import; `populateDartImportNamespaces` publishes each
  // library's names once and applies this directive's `show` / `hide` there.
  return { kind: 'wildcard', targetRaw: raw, reexportsName: false, ...metadata };
}

/** Container generics whose single type argument is the runtime element
 *  type a receiver resolves against (`Future<User>` → `User`). */
const SINGLE_ARG_CONTAINERS = /^(?:Future|FutureOr|Iterable|Set|Stream|Optional)<(.+)>$/;

/** Bare container names. When a type normalizes to one of these (e.g. the
 *  generic args were stripped upstream so `Future<User>` arrived as `Future`),
 *  binding to it would let a same-named user class capture the receiver — a
 *  wrong edge. We suppress the binding instead (leaving the call unresolved,
 *  matching the legacy DAG) rather than bind to the container name. */
const BARE_CONTAINER_TYPES: ReadonlySet<string> = new Set([
  'Future',
  'FutureOr',
  'List',
  'Iterable',
  'Set',
  'Stream',
  'Optional',
]);

// A callback's return type and a record's fields can have their own prefixes.
const FUNCTION_OR_RECORD = /\)\??$/;

export function normalizeDartType(text: string): string {
  let s = text.trim();
  if (FUNCTION_OR_RECORD.test(s)) return s;
  // Keep the element type for the index step only. A dynamic or void
  // element gives the resolver no usable type fact at this binding.
  if (listType.test(s)) {
    const list = dartNominalType(s);
    if (!list || /<(?:void|dynamic)\??>\??$/.test(list)) return 'List';
    return list;
  }
  s = s.replace(/\?$/, '');
  // Unwrap a single-arg container generic once (`Future<User>` → `User`).
  const gen = SINGLE_ARG_CONTAINERS.exec(s);
  if (gen?.[1] !== undefined) s = gen[1].trim().replace(/\?$/, '');
  // Drop a library/namespace prefix (`prefix.User` → `User`).
  const dot = s.lastIndexOf('.');
  if (dot !== -1) s = s.slice(dot + 1);
  return s;
}

/**
 * What awaiting a value of this declared type yields — `Future<User>` /
 * `FutureOr<User>` → `User`; `undefined` for anything else, including a
 * `Future<void>` / `Future<dynamic>` (nothing to type) and a non-awaitable
 * container (`List<User>` is NOT unwrapped by an await). The Dart
 * `elementTypeOf` answers the fold's `await` route with this.
 */
export function dartAwaitedType(text: string): string | undefined {
  const m = /^(?:Future|FutureOr)<(.+)>$/.exec(text.trim().replace(/\?+$/, ''));
  if (m === null || m[1] === undefined) return undefined;
  // A library prefix is KEPT (`models.User` stays `models.User`): the
  // qualifier is what rules out a same-named local class, and the receiver
  // lookups read a `.` qualifier as a namespace-import handle — binding the
  // named class through that import or nothing, never the bare tail.
  const inner = m[1].trim().replace(/\?+$/, '');
  return inner === '' || inner === 'void' || inner === 'dynamic' ? undefined : inner;
}

type IndexRoute = Extract<ElementAccessRoute, { kind: 'index' }>;
type IndexedType = string | SymbolDefinition | undefined;
type IndexScopes = NonNullable<IndexRoute['declarationContext']>['indexes'];

function prefixedIndexType(
  imports: readonly ImportEdge[],
  name: string,
  scopes: IndexScopes,
): IndexedType {
  if (imports.length !== 1) return;
  const [entry] = imports;
  if (entry.kind !== 'namespace' || !importNameFiltersAllow(entry.nameFilters, name)) return;
  if (entry.targetExportedName === 'dart:core' || entry.targetExportedName === 'dart:async')
    return name;
  if (entry.targetFile) return scopes.namespaceExportsByFile?.get(entry.targetFile)?.get(name);
}

function claimedIndexType(
  claim: NameClaimResult,
  root: string,
  member: string | undefined,
  scopes: IndexScopes,
): IndexedType {
  if (member) return prefixedIndexType(claim.imports, member, scopes);
  if (claim.status === 'absent') return root;
  if (claim.status === 'resolved' && claim.bindings.length === 1) return claim.bindings[0].def;
}

function indexAliasTarget(via: IndexRoute, name: string, asserted: boolean): IndexedType {
  const context = via.declarationContext;
  const binding = context?.operandBinding;
  if (!context || !binding) return;
  return indexedTarget(
    operandSpelling(binding, name),
    context.indexes,
    asserted ? 'asserted-key' : 'key',
  )?.type;
}

function operandSpelling(binding: TypeRef, spelling: string): IndexedSpelling {
  return { spelling, scope: binding.declaredAtScope, position: binding.lookupPosition };
}

type IndexedTypeUse = 'key' | 'asserted-key' | 'literal' | 'null' | 'subscript';

interface IndexedSpelling {
  readonly spelling: string;
  readonly scope: TypeRef['declaredAtScope'];
  readonly position: SourcePosition | undefined;
  readonly alias?: { readonly def: SymbolDefinition; readonly caller: IndexedSpelling };
}

function indexedTypeInLibrary(
  site: IndexedSpelling,
  scopes: IndexScopes,
  use: IndexedTypeUse,
  active: Set<string>,
): IndexedType | IndexedSpelling {
  const { spelling, scope, position, alias } = site;
  if (nonIntegerIndexShape(spelling)) return spelling;
  // A typedef's parameter stands for a type written in the caller's library.
  // Follow only the selected argument, retaining its imports and outer aliases.
  if (alias) {
    const slot = alias.def.typeParameters?.findIndex((p) => p.name === spelling) ?? -1;
    if (slot >= 0) {
      const argument = typeApplicationArguments(alias.caller.spelling)?.[slot];
      if (!argument) return;
      active.delete(alias.def.nodeId);
      return { ...alias.caller, spelling: argument };
    }
  }
  const [root, member] = spelling.split('<', 1)[0].split('.', 2);
  const claim = lookupNameClaim(scope, root, scopes, { purpose: 'type', position });
  const def = claimedIndexType(claim, root, member, scopes);
  // FutureOr<T> admits null exactly when T does.
  if (use === 'null' && def === 'FutureOr' && spelling.endsWith('>')) {
    return { ...site, spelling: spelling.slice(spelling.indexOf('<') + 1, -1) };
  }
  return def;
}

// The SDK list and null checks inspect the suffix itself. Other lookups
// resolve the underlying type, retaining nullability on the target.
function indexedSpelling(site: IndexedSpelling, use: IndexedTypeUse): IndexedSpelling {
  if (use === 'key' || use === 'null' || !site.spelling.endsWith('?')) return site;
  return { ...site, spelling: site.spelling.slice(0, -1) };
}

/** Resolve a list key or a selected method's formal in its declaring library. */
export function resolveDartIndexedType(
  name: string,
  from: TypeRef['declaredAtScope'],
  scopes: IndexScopes,
  position: SourcePosition | undefined,
  use: IndexedTypeUse,
): IndexedType {
  return indexedTarget({ spelling: name, scope: from, position }, scopes, use)?.type;
}

interface IndexedTarget {
  readonly type: NonNullable<IndexedType>;
  readonly site: IndexedSpelling;
  readonly nullable: boolean;
}

function indexedAliasSite(
  def: SymbolDefinition,
  caller: IndexedSpelling,
  scopes: IndexScopes,
  seen: Set<string>,
): IndexedSpelling | undefined {
  const scope = scopes.moduleScopes.get(def.filePath);
  if (!def.declaredType || !scope || seen.has(def.nodeId)) return;
  seen.add(def.nodeId);
  return { spelling: def.declaredType, scope, position: def.nameRange, alias: { def, caller } };
}

// Preserve the library and type arguments at the end of an alias chain.
// A subscript compares nominal identities, including a nullable alias.
function indexedTarget(
  initial: IndexedSpelling,
  scopes: IndexScopes,
  use: IndexedTypeUse,
): IndexedTarget | undefined {
  let site: IndexedSpelling | undefined = initial;
  let extension: IndexedTarget | undefined;
  let nullable = false;
  const seen = new Set<string>();
  // Resolve each spelling in the library that wrote it. A user's int alias
  // can shadow the core type, and an imported alias can hide its own helpers.
  while (site) {
    nullable ||= site.spelling.endsWith('?');
    site = indexedSpelling(site, use);
    const def = indexedTypeInLibrary(site, scopes, use, seen);
    if (!def) break;
    if (typeof def === 'string')
      return extension && def !== 'int' ? extension : { type: def, site, nullable };
    if ('spelling' in def) {
      site = def;
      continue;
    }
    // A single implemented interface is not evidence of int until its
    // alias chain leads to the SDK type. Keep the owner on an unknown path.
    const target = { type: def, site, nullable };
    if (def.type === 'Class' && use !== 'subscript') extension = target;
    else if (def.type !== 'TypeAlias') return target;
    site = indexedAliasSite(def, site, scopes, seen);
  }
  return extension;
}

function invalidIndexOperand(via: IndexRoute, asserted = false, nullable = false): boolean {
  const key = via.operand;
  if (!key) return false;
  if (key.kind === 'literal') return invalidDartListIndex(key.value);
  const type = asserted || nullable ? key.value.replace(/\?$/, '') : key.value;
  if (nonIntegerIndexShape(type)) return true;
  // Resolve the declared name before treating a spelling such as List<T>
  // as an SDK collection. Its type arguments do not belong to the name.
  const name = type.split('<', 1)[0];
  const target = indexAliasTarget(via, type, asserted || nullable);
  if (target === 'Null') return !nullable;
  // A concrete class or enum cannot implement the SDK's final int.
  if (typeof target === 'object') return target.type === 'Class' || target.type === 'Enum';
  if (target === 'int') return false;
  return (
    listType.test(type) ||
    (!name.includes('.') && invalidDartListIndex(name)) ||
    (target !== undefined && invalidDartListIndex(target))
  );
}

// The index fold receives the use site's original position, including on
// cache replay. The same spelling in another file must not inherit a guard.
const guardedDartIndexSites = new WeakMap<SourcePosition, DartIndexGuards>();

/** The captured key and element guards apply to the final subscript alone. */
function dartSubscriptAt(site: ReferenceSite, scopes: IndexScopes) {
  const steps = decodeReceiverChain(site.receiverChain)?.steps.filter(
    (step) => step.kind === 'index',
  );
  const ordinal = site.indexOrdinal ?? 0;
  const route = indexAccessRoute(steps?.[ordinal]?.operand, site, scopes, {
    declaredAtScope: site.lookupScope,
  });
  const guards =
    steps?.length === ordinal + 1 ? guardedDartIndexSites.get(site.atRange) : undefined;
  return { route, guards };
}

function sameKeyName(formal: IndexedTarget, actual: IndexedTarget): boolean {
  if (typeof formal.type === 'object')
    return typeof actual.type === 'object' && formal.type.nodeId === actual.type.nodeId;
  // A failed workspace lookup alone is not proof that two spellings in
  // different libraries denote the same type.
  return formal.type === actual.type && dartTypeExcludesNull(formal.type);
}

// Resolve each argument in the library that supplied it, including through
// typedefs. Bound the full expansion so a recursive alias cannot loop.
function sameKeyApplication(
  formal: IndexedTarget,
  actual: IndexedTarget,
  scopes: IndexScopes,
): boolean {
  const pairs = [{ formal, actual }];
  for (const pair of pairs) {
    if (!sameKeyName(pair.formal, pair.actual)) return false;
    const left = pair.formal.site;
    const right = pair.actual.site;
    const expected = typeApplicationArguments(left.spelling) ?? [];
    const given = typeApplicationArguments(right.spelling) ?? [];
    if (expected.length !== given.length || pairs.length + expected.length > 64) return false;
    for (const [i, spelling] of expected.entries()) {
      const a = indexedTarget({ ...left, spelling }, scopes, 'subscript');
      const b = indexedTarget({ ...right, spelling: given[i] }, scopes, 'subscript');
      if (!a || !b || (b.nullable && !a.nullable)) return false;
      pairs.push({ formal: a, actual: b });
    }
  }
  return true;
}

function acceptsScalarKey(formal: IndexedTarget, actual: IndexedTarget['type'], literal: boolean) {
  if (actual === 'Null') return formal.nullable || formal.type === 'Null';
  if (formal.type === 'Object') return typeof actual !== 'string' || dartTypeExcludesNull(actual);
  if (formal.type === 'num') return actual === 'int' || actual === 'double' || actual === 'num';
  if (formal.type === 'double' && literal && actual === 'int') return true;
  return literal && formal.type === actual;
}

/** The operator and its operand can be written in different libraries.
 * Rebind the matching subscript, including aliases and local null checks,
 * without taking the type argument of the workspace List as its result. */
export function acceptsDartSubscriptKey(
  parameter: IndexedSpelling,
  site: ReferenceSite,
  scopes: IndexScopes,
  nullableResult: boolean,
): boolean {
  const formal = indexedTarget(parameter, scopes, 'subscript');
  if (!formal) return false;
  const { route, guards } = dartSubscriptAt(site, scopes);
  if (nullableResult && !guards?.element) return false;
  const asserted = !!guards?.key;
  const operand = route.operand;
  if (operand?.kind === 'literal') return acceptsScalarKey(formal, operand.value, true);
  if (formal.type === 'int') return !invalidIndexOperand(route, asserted, formal.nullable);
  const binding = route.declarationContext?.operandBinding;
  const spelling = operand && dartNominalType(operand.value);
  if (!binding || !spelling) return false;
  const actual = indexedTarget(operandSpelling(binding, spelling), scopes, 'subscript');
  if (!actual || (actual.nullable && !formal.nullable && !asserted)) return false;
  // An ancestor proves a nominal supertype, but its identity alone cannot
  // establish the arguments of a parameterized supertype.
  if (
    typeof formal.type === 'object' &&
    typeof actual.type === 'object' &&
    !formal.site.spelling.includes('<') &&
    scopes.methodDispatch.mroFor(actual.type.nodeId).includes(formal.type.nodeId)
  )
    return true;
  return acceptsScalarKey(formal, actual.type, false) || sameKeyApplication(formal, actual, scopes);
}

export function markGuardedDartIndex(
  position: SourcePosition,
  guards: DartIndexGuards | true,
): void {
  guardedDartIndexSites.set(
    position,
    guards === true ? { container: false, element: true } : guards,
  );
}

/** Look up a workspace operator before applying the SDK list rules. A
 * prefixed SDK List needs its library binding, so leave it to coreListType. */
export function dartIndexedTypeName(spelling: string): string | undefined {
  const name = dartNominalType(spelling)?.split(/[<?]/u, 1)[0];
  return name?.includes('.') ? undefined : name;
}

export function dartElementTypeOf(
  containerType: string,
  via: ElementAccessRoute,
): string | undefined {
  if (via.kind === 'await') return dartAwaitedType(containerType);
  if (via.kind !== 'index') return;
  const list = coreListType(containerType, via);
  // Workspace operators supply their own key type and result.
  if (!list && !dartIndexedTypeName(containerType)) return;
  const at = via.declarationContext?.useSite.atRange;
  const guards = at && guardedDartIndexSites.get(at);
  // A nullable receiver needs a guard even when a workspace operator
  // supplies the result and the fold ignores the SDK element spelling.
  const checkedList = via.selectedMember ? guards?.container : guards?.precedingContainers;
  if (via.declarationContext && containerType.endsWith('?') && !checkedList)
    return via.rejectOperand?.();
  if (!list) return;
  if (invalidIndexOperand(via, !!via.selectedMember && guards?.key)) return via.rejectOperand?.();
  return listElement(list, via, guards);
}

function coreListType(type: string, via: IndexRoute): string | undefined {
  const match = listType.exec(type);
  if (!match) return;
  // Indexing can receive the original declaration spelling, including
  // whitespace inside nested type arguments. Keep both library prefixes.
  const list = dartNominalType(type);
  if (!list) return;
  const prefix = match[1];
  if (!prefix) return via.hasDeclaration?.('List') ? undefined : list;
  // A qualified List is looked up through its prefix alone. Its element
  // may have its own, unrelated namespace qualifier.
  const core = via.hasDeclaration?.(prefix, (claim) =>
    claim.imports.some(
      (entry) =>
        entry.targetExportedName === 'dart:core' &&
        importNameFiltersAllow(entry.nameFilters, 'List'),
    ),
  );
  return core ? list.slice(prefix.length + 1) : undefined;
}

function listElement(
  containerType: string,
  via: IndexRoute,
  guards?: DartIndexGuards,
): string | undefined {
  const element = /^List<(.+)>\??$/.exec(containerType)?.[1];
  if (!element || element === 'dynamic' || element === 'void') return;
  if (containerType.endsWith('?') && !via.declarationContext) {
    // A nested-list lookahead has no use site. Keep the result nullable
    // until the actual subscript can supply its own guard.
    return element.endsWith('?') ? element : element + '?';
  }
  if (!via.selectedMember) return element;
  // Resolve the member on the declaration (Box for Box<String>). Earlier
  // subscripts still need all type arguments to compute the next element.
  const owner = element.split('<', 1)[0].replace(/\?$/, '');
  return element.endsWith('?') && !guards?.element ? owner + '?' : owner;
}

function bindingType(captures: CaptureMatch, text: string): string {
  // Collection annotations rule out an integer key. Use a dynamic element
  // when the parameter lost its type arguments or the collection is raw.
  // A bare container name could bind a same-named user class.
  if (captures['@type-binding.parameter'] || captures['@type-binding.annotation']) {
    // The nominal parser cannot represent callback signatures. Preserve the
    // outer type so List<T> Function() and List<int Function()> remain distinct
    // until the index step has checked whether List is an integer alias.
    if (FUNCTION_OR_RECORD.test(text) || (listType.test(text) && text.includes('('))) return text;
    if (/^(?:List|Set|Iterable|Future|FutureOr|Stream)\??$/.test(text))
      return text.replace(/\?$/, '') + '<dynamic>';
    if (/^(?:Set|Iterable|Future|FutureOr|Stream)</.test(text)) return text;
    // The extractor retains the full spelling for an index key. Ordinary
    // receiver lookup still uses the named class, including its library prefix.
    if (!listType.test(text) && text.includes('<')) return text.split('<', 1)[0];
  }
  // Keep qualified names, including namespace calls (#3498).
  if (
    (captures['@type-binding.constructor'] && text.includes('.')) ||
    /^[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*\??$/.test(text)
  ) {
    return text.replace(/\?$/, '');
  }
  // Only the await step can unwrap a Future returned by a call (DART-04).
  if (captures['@type-binding.return'] && dartAwaitedType(text) !== undefined) {
    return text.trim().replace(/\?$/, '');
  }
  return normalizeDartType(text);
}

export function interpretDartTypeBinding(captures: CaptureMatch): ParsedTypeBinding | null {
  const nameCap = captures['@type-binding.name'];
  const typeCap = captures['@type-binding.type'];
  if (nameCap === undefined || typeCap === undefined) return null;
  const rawType = bindingType(captures, typeCap.text);
  if (
    rawType === '' ||
    (rawType === 'void' &&
      !captures['@type-binding.parameter'] &&
      !captures['@type-binding.annotation']) ||
    rawType === 'dynamic' ||
    BARE_CONTAINER_TYPES.has(rawType)
  ) {
    return null;
  }

  let source: TypeRef['source'] = 'annotation';
  if (captures['@type-binding.self'] !== undefined) source = 'self';
  else if (captures['@type-binding.constructor'] !== undefined) source = 'constructor-inferred';
  else if (captures['@type-binding.parameter'] !== undefined) source = 'parameter-annotation';
  else if (captures['@type-binding.return'] !== undefined) source = 'return-annotation';
  else if (captures['@type-binding.annotation'] !== undefined) source = 'annotation';

  return { boundName: nameCap.text, rawTypeName: rawType, source };
}
