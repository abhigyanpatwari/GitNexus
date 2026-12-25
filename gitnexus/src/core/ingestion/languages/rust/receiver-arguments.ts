import type { SymbolDefinition } from 'gitnexus-shared';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { canonicalRustIdent, unbraceArgument } from './visibility.js';

export type ArgumentSite = Pick<SymbolDefinition, 'type' | 'filePath' | 'declarationRange'>;

/** A name or literal, or a numeric parameter slot. An alias or a default
 * carries the scope of its fixed arguments across substitutions. */
export interface ReceiverArgument {
  readonly head: string | number;
  readonly args?: readonly ReceiverArgument[];
  readonly at?: ArgumentSite;
}

const MAX_DEPTH = 32;
const UNKNOWN: ReceiverArgument = { head: '' };

/** Lifetimes can be elided and cannot distinguish overlapping impls.
 * A character constant has a closing quote and occupies a const slot. */
export function receiverTypeArguments(spelling: string): string[] | undefined {
  const args = typeApplicationArguments(spelling);
  if (!args || !spelling.includes("'")) return args;
  return args.filter((arg) => !/^'(?:r#)?[_\p{XID_Start}][_\p{XID_Continue}]*$/u.test(arg));
}

function borrowed(text: string, nested: (child: string) => ReceiverArgument): ReceiverArgument {
  const type = text
    .slice(1)
    .trimStart()
    .replace(/^'[_\p{XID_Start}][_\p{XID_Continue}]*\s*/u, '');
  const mutable = /^mut\s/.test(type);
  const referent = mutable ? type.slice(3).trimStart() : type;
  return { head: mutable ? '&mut' : '&', args: [nested(referent)] };
}

function tuple(text: string, nested: (child: string) => ReceiverArgument): ReceiverArgument {
  const body = text.slice(1, -1).trim();
  if (!body) return { head: '()' };
  const fields = typeApplicationArguments('tuple<' + body + '>');
  if (!fields) return UNKNOWN;
  if (fields.length === 1 && !body.endsWith(',')) return nested(fields[0]);
  return { head: '()', args: fields.map(nested) };
}

export function argumentPattern(
  text: string,
  parameters: ReadonlyMap<string, ReceiverArgument>,
  at?: ArgumentSite,
  hole?: () => number,
  depth = 0,
): ReceiverArgument {
  if (depth > MAX_DEPTH) return UNKNOWN;
  if (text === '_' && hole) return { head: hole() };
  const bare = unbraceArgument(text);
  const variable = parameters.get(canonicalRustIdent(bare));
  if (variable !== undefined) return variable;
  const nested = (arg: string) => argumentPattern(arg, parameters, at, hole, depth + 1);
  if (text.startsWith('&')) return borrowed(text, nested);
  if (text.startsWith('(') && text.endsWith(')')) return tuple(text, nested);
  const open = bare.startsWith("'") ? -1 : text.indexOf('<');
  if (open < 0) return at ? { head: text, at } : { head: text };
  const args = receiverTypeArguments(text);
  if (!args) return UNKNOWN;
  return { head: text.slice(0, open).trimEnd(), args: args.map(nested), ...(at && { at }) };
}

/** A written application can omit trailing defaults. Each default can
 * name an earlier parameter and must be interpreted in declaration order. */
export function applyDefaults(
  owner: SymbolDefinition,
  supplied: readonly ReceiverArgument[],
): readonly ReceiverArgument[] {
  const params = owner.typeParameters;
  if (!params || params.length <= supplied.length) return supplied;
  const args = [...supplied];
  const previous = new Map<string, ReceiverArgument>();
  for (const [i, param] of params.entries()) {
    if (i >= supplied.length) {
      if (!param.defaultType) break;
      args.push(argumentPattern(param.defaultType, previous, owner));
    }
    previous.set(param.name, args[i]);
  }
  return args;
}

/** A repeated parameter references one subtree. Bound expansion even
 * for alias chains that double the number of arguments at each level. */
export function substitute(
  args: readonly ReceiverArgument[],
  supplied: readonly ReceiverArgument[],
): ReceiverArgument[] {
  let remaining = 1024;
  function replace(arg: ReceiverArgument, depth: number): ReceiverArgument {
    if (--remaining < 0 || depth > MAX_DEPTH) return UNKNOWN;
    if (typeof arg.head === 'number') return supplied[arg.head] ?? UNKNOWN;
    if (!arg.args) return arg;
    return { ...arg, args: arg.args.map((child) => replace(child, depth + 1)) };
  }
  return args.map((arg) => replace(arg, 0));
}

/** Unify a single impl with a single receiver. Impl variables are
 * nonnegative and inference holes at the call site are negative. */
export function receiverMatcher() {
  const bindings = new Map<number, ReceiverArgument>();
  let remaining = 2048;
  function resolve(arg: ReceiverArgument): ReceiverArgument {
    while (typeof arg.head === 'number') {
      const known = bindings.get(arg.head);
      if (!known) break;
      arg = known;
    }
    return arg;
  }
  // A variable cannot be bound to a type containing itself, e.g. T = Vec<T>.
  function occurs(slot: number, arg: ReceiverArgument): boolean {
    if (--remaining < 0) return true;
    const value = resolve(arg);
    return value.head === slot || !!value.args?.some((child) => occurs(slot, child));
  }
  function bind(slot: number, arg: ReceiverArgument): boolean {
    if (occurs(slot, arg)) return false;
    bindings.set(slot, arg);
    return true;
  }
  function match(expected: ReceiverArgument, supplied: ReceiverArgument): boolean {
    if (--remaining < 0) return false;
    const left = resolve(expected);
    const right = resolve(supplied);
    if (left.head === '' || right.head === '') return false;
    if (left.head === right.head) {
      const a = left.args ?? [];
      const b = right.args ?? [];
      return a.length === b.length && a.every((arg, i) => match(arg, b[i]));
    }
    if (typeof left.head === 'number') return bind(left.head, right);
    if (typeof right.head === 'number') return bind(right.head, left);
    return false;
  }
  return match;
}
