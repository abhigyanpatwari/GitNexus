import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { matchingGoDelimiter } from './generic-type-parameters.js';
import { boundGoIndex, permitsGoIndex } from './index-operand.js';
import { goIndexType, selectGoName, goTypeDeclarationKey } from './index-scalar.js';
import { goElementSpelling, goMapValueType, skipGoTypeTrivia } from './interpret.js';
import { goReceiverHasMethod } from './index-constant.js';
// A provider-owned expression binding for a call whose arguments cannot bind.
// '$' is not a Go identifier character, so a source type cannot have this spelling.
export const REJECTED_GO_CALL = '$invalid-call';
const LINE_TERMINATOR_RE = /[\n\r\u2028\u2029]/;

/** Separate the element spelling from a slice or fixed array bound, including nested delimiters. */
export function matchGoSliceElement(
  type: string,
): { readonly bracket: string; readonly element: string } | undefined {
  if (!type.startsWith('[')) return undefined;
  const close = matchingGoDelimiter(type, 0);
  if (close < 0) return undefined;
  const rest = type.slice(close + 1);
  const first = rest.search(/\S/);
  const element = first < 0 ? rest.slice(-1) : goElementSpelling(rest, first);
  if (!element || LINE_TERMINATOR_RE.test(element)) return undefined;
  return { bracket: type.slice(1, close), element };
}

type IndexRoute = Extract<ElementAccessRoute, { kind: 'index' }>;
function indexedGoSequence(
  sequence: { readonly bracket: string; readonly element: string },
  via: IndexRoute,
  pointer: boolean,
): string | undefined {
  const bound = skipGoTypeTrivia(sequence.bracket, 0);
  if (
    bound === undefined ||
    (pointer && bound === sequence.bracket.length) ||
    !permitsGoIndex(via, undefined, sequence.bracket)
  )
    return via.rejectOperand?.();
  return sequence.element.trim();
}

function isGoMapSpelling(name: string): boolean {
  if (!name.startsWith('map')) return false;
  const open = skipGoTypeTrivia(name, 3);
  return open !== undefined && name[open] === '[';
}

/** A defined collection is indexed using its underlying type, in its declaration scope. */
export function goContainerElement(
  container: string,
  route: ElementAccessRoute,
): string | undefined {
  if (route.kind !== 'index') return;
  if (container === REJECTED_GO_CALL) return route.rejectOperand?.();
  let via = boundGoIndex(route);
  let name = container.trim();
  let pointer = false;
  const seen = new Set<string>();
  for (;;) {
    if (!pointer && name.startsWith('*')) {
      pointer = true;
      name = name.slice(skipGoTypeTrivia(name, 1) ?? name.length);
    }
    const sequence = matchGoSliceElement(name);
    if (sequence) return indexedGoSequence(sequence, via, pointer);
    if (!pointer && isGoMapSpelling(name)) return indexedGoMap(name, via, route);
    const alias = indexedGoAlias(name, via);
    if (!alias) return indexedGoScalar(name, via, pointer);
    if (seen.has(alias.id)) return;
    seen.add(alias.id);
    name = alias.name;
    via = alias.via;
  }
}

/** A map element is unaddressable. Its value method set excludes methods that
 * require an implicit address. Explicit pointer elements keep both method sets. */
function indexedGoMap(
  container: string,
  keyRoute: IndexRoute,
  access: IndexRoute,
): string | undefined {
  const value = goMapValueType(
    container,
    (key) => permitsGoIndex(keyRoute, key),
    keyRoute.rejectOperand,
  );
  const member = access.selectedMember;
  const indexes = keyRoute.declarationContext?.indexes;
  if (value && member && indexes && access.markMemberlessElement) {
    const type = goIndexType(value, keyRoute, 'key');
    const owner = type?.declaration;
    if (
      owner &&
      type.kind !== 'pointer' &&
      goReceiverHasMethod(owner, member, false, indexes) === false &&
      goReceiverHasMethod(owner, member, true, indexes) === true
    )
      access.markMemberlessElement();
  }
  return value;
}

function indexedGoAlias(name: string, via: IndexRoute) {
  const ctx = via.declarationContext;
  if (!ctx || !/^[\p{L}_][\p{L}\p{Nd}_]*$/u.test(name)) return;
  const selected = selectGoName(name, ctx, ctx.indexes, 'type');
  if (!selected || selected === 'predeclared') return;
  const { def, scope } = selected;
  if (!def.declaredType || !['Class', 'Typedef', 'TypeAlias'].includes(def.type)) return;
  return {
    id: goTypeDeclarationKey(def),
    name: def.declaredType.trim(),
    via: { ...via, declarationContext: { ...ctx, scope, position: def.nameRange } },
  };
}

function indexedGoScalar(name: string, via: IndexRoute, pointer: boolean): string | undefined {
  const known = goIndexType(name, via, 'key');
  if (!known) return;
  if (pointer || known.kind !== 'scalar' || known.base !== 'string' || !permitsGoIndex(via))
    return via.rejectOperand?.();
  // String indexing returns the predeclared byte type, whose method set is empty.
  if (via.operand) via.markMemberlessElement?.();
  return 'uint8';
}
