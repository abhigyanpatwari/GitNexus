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

import type {
  CaptureMatch,
  ParsedImport,
  ParsedTypeBinding,
  TypeRef,
  SourcePosition,
} from 'gitnexus-shared';
import { dartNominalType } from './nullable-heritage.js';
import { invalidDartListIndex } from './built-ins.js';
import { HERITAGE_MARKER_PREFIX } from '../../utils/heritage-marker.js';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';

/** Marker prefix carried on a side-effect `ParsedImport.targetRaw` for
 *  `implements`/`with` heritage, consumed by `emitDartHeritageEdges`. Aliased to
 *  the shared codec prefix (#1994) so the Dart wire prefix has a single source of
 *  truth and cannot desync from `encodeMarker`/`decodeMarker`. */
export const DART_HERITAGE_PREFIX = HERITAGE_MARKER_PREFIX;

function stripQuotes(s: string): string {
  return s.replace(/^['"]|['"]$/g, '');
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

export function normalizeDartType(text: string): string {
  let s = text.trim();
  // Strip nullable suffix (`User?` → `User`).
  s = s.replace(/\?+$/, '');
  // Keep the element type for the index step only. A dynamic or void
  // element gives the resolver no usable type fact at this binding.
  if (s.startsWith('List<')) {
    const list = dartNominalType(s);
    return list && !/^List<(?:void|dynamic)\??>$/.test(list) ? list : 'List';
  }
  // Unwrap a single-arg container generic once (`Future<User>` → `User`).
  const gen = SINGLE_ARG_CONTAINERS.exec(s);
  if (gen !== null && gen[1] !== undefined) s = gen[1].trim().replace(/\?+$/, '');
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

function indexAliasTarget(via: IndexRoute, name: string): string | undefined {
  let target: string | undefined;
  via.hasDeclaration?.(name, (claim) => {
    if (claim.status !== 'resolved' || claim.bindings.length !== 1) return false;
    const { def } = claim.bindings[0];
    if (def.type !== 'TypeAlias') return false;
    target = def.declaredType;
    return true;
  });
  return target;
}

function invalidIndexOperand(via: IndexRoute): boolean {
  const key = via.operand;
  if (!key) return false;
  if (key.kind === 'literal') return invalidDartListIndex(key.value);
  if (key.value.endsWith('?') || key.value.startsWith('List<')) return true;
  // `typedef String = int` overrides a built-in spelling only when the
  // target itself still refers to the core integer type.
  const target = indexAliasTarget(via, key.value);
  if (target === 'int') return via.hasDeclaration?.('int') ?? false;
  return invalidDartListIndex(key.value) || (target !== undefined && invalidDartListIndex(target));
}

// The index fold receives the use site's original position, including on
// cache replay. The same spelling in another file must not inherit a guard.
const guardedDartIndexSites = new WeakSet<SourcePosition>();

export function markGuardedDartIndex(position: SourcePosition): void {
  guardedDartIndexSites.add(position);
}

export function dartElementTypeOf(
  containerType: string,
  via: ElementAccessRoute,
): string | undefined {
  if (via.kind === 'await') return dartAwaitedType(containerType);
  if (via.kind !== 'index' || !containerType.startsWith('List<')) return;
  if (via.hasDeclaration?.('List')) return;
  if (invalidIndexOperand(via)) return via.rejectOperand?.();
  let element = /^List<(.+)>\??$/.exec(containerType)?.[1];
  if (element?.endsWith('?')) {
    const at = via.declarationContext?.useSite.atRange;
    // A look-ahead probe for another index has no use site. Leave the
    // nullable spelling intact until a member access can prove the guard.
    if (at && via.selectedMember && guardedDartIndexSites.has(at)) element = element.slice(0, -1);
  }
  if (!element || element === 'dynamic' || element === 'void') return;
  return element;
}

function bindingType(captures: CaptureMatch, text: string): string {
  // Collection annotations rule out an integer key. Use a dynamic element
  // when the parameter lost its type arguments or the collection is raw.
  // A bare container name could bind a same-named user class.
  if (captures['@type-binding.parameter'] || captures['@type-binding.annotation']) {
    if (/^(?:List|Set|Iterable)\??$/.test(text)) return text.replace(/\?$/, '') + '<dynamic>';
    if (/^(?:Set|Iterable)</.test(text)) return text;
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
    rawType === 'void' ||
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
