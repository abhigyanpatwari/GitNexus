import type { SymbolDefinition } from 'gitnexus-shared';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import {
  arrayLengthSeparator,
  canonicalRustIdent,
  rustSyntaxOffsets,
  unbraceArgument,
} from './visibility.js';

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
const LIFETIME_PREFIX = /^'(?:r#)?[_\p{XID_Start}][_\p{XID_Continue}]*/u;

/** Lifetimes can be elided and cannot distinguish overlapping impls.
 * A character constant has a closing quote and occupies a const slot. */
export function receiverTypeArguments(spelling: string): string[] | undefined {
  const args = typeApplicationArguments(spelling);
  if (!args || !spelling.includes("'")) return args;
  return args.filter((arg) => LIFETIME_PREFIX.exec(arg)?.[0] !== arg);
}

/** Punctuation can follow the keyword directly. Unicode identifiers such
 * as mutα are a single token and still denote an immutable referent. */
export const isMutableBorrow = (type: string): boolean => /^mut(?!\p{XID_Continue})/u.test(type);

function borrowed(text: string, nested: (child: string) => ReceiverArgument): ReceiverArgument {
  const type = text.slice(1).trimStart().replace(LIFETIME_PREFIX, '').trimStart();
  const mutable = isMutableBorrow(type);
  const referent = mutable ? type.slice(3).trimStart() : type;
  return { head: mutable ? '&mut' : '&', args: [nested(referent)] };
}

function rawPointer(text: string, nested: (child: string) => ReceiverArgument): ReceiverArgument {
  const pointer = /^\*\s*(const|mut)(?!\p{XID_Continue})\s*/u.exec(text);
  if (!pointer) return UNKNOWN;
  return { head: '*' + pointer[1], args: [nested(text.slice(pointer[0].length))] };
}

const FUNCTION_POINTER = /^(?:(unsafe)\s+)?(?:(extern)(?:\s*"([^"\\]*)")?\s+)?fn\s*\(/;

function signatureEnd(text: string, start: number): number {
  let depth = 1;
  for (const i of rustSyntaxOffsets(text, start)) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return i;
  }
  return -1;
}

/** Parameter names are optional. A path starting with std:: has no name. */
function functionParameterType(parameter: string): string {
  return parameter.replace(/^(?:r#)?[_\p{XID_Start}]\p{XID_Continue}*\s*:(?!:)\s*/u, '');
}

/** The last child is always the result, including an implicit unit. Safety
 * and ABI distinguish otherwise equal signatures. Bare extern means C. */
function functionPointer(
  text: string,
  prefix: RegExpExecArray,
  nested: (child: string) => ReceiverArgument,
): ReceiverArgument {
  const start = prefix[0].length;
  const end = signatureEnd(text, start);
  if (end < 0) return UNKNOWN;
  const inputs = text.slice(start, end).trim();
  const fields = inputs ? typeApplicationArguments('fn<' + inputs + '>') : [];
  const output = text.slice(end + 1).trimStart();
  if (!fields || (output && !output.startsWith('->'))) return UNKNOWN;
  const args = fields.map((field) => nested(functionParameterType(field)));
  args.push(nested(output ? output.slice(2).trimStart() : '()'));
  const abi = prefix[2] ? (prefix[3] ?? 'C') : 'Rust';
  return { head: (prefix[1] ? 'fn unsafe ' : 'fn ') + abi, args };
}

function sequence(text: string, nested: (child: string) => ReceiverArgument): ReceiverArgument {
  const body = text.slice(1, -1).trim();
  const split = arrayLengthSeparator(body);
  if (split < 0) return { head: '[]', args: [nested(body)] };
  return {
    head: '[;]',
    args: [nested(body.slice(0, split).trimEnd()), nested(body.slice(split + 1).trimStart())],
  };
}

function tuple(text: string, nested: (child: string) => ReceiverArgument): ReceiverArgument {
  const body = text.slice(1, -1).trim();
  if (!body) return { head: '()' };
  const fields = typeApplicationArguments('tuple<' + body + '>');
  if (!fields) return UNKNOWN;
  if (fields.length === 1 && !body.endsWith(',')) return nested(fields[0]);
  return { head: '()', args: fields.map(nested) };
}

function structuralArgument(
  text: string,
  nested: (child: string) => ReceiverArgument,
): ReceiverArgument | undefined {
  if (text.startsWith('&')) return borrowed(text, nested);
  if (text.startsWith('*')) return rawPointer(text, nested);
  if (text.startsWith('(') && text.endsWith(')')) return tuple(text, nested);
  if (text.startsWith('[') && text.endsWith(']')) return sequence(text, nested);
  const signature = text.includes('(') && FUNCTION_POINTER.exec(text);
  if (signature) return functionPointer(text, signature, nested);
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
  const structural = structuralArgument(text, nested);
  if (structural) return structural;
  const open = bare.startsWith("'") ? -1 : text.indexOf('<');
  if (open < 0) return at ? { head: text, at } : { head: text };
  const args = receiverTypeArguments(text);
  if (!args) return UNKNOWN;
  return { head: text.slice(0, open).trimEnd(), args: args.map(nested), ...(at && { at }) };
}

/** Defaults can repeat entire earlier arguments. If the expansion budget
 * runs out, no caller may assume that a parameter occurs only once. */
export function parameterCounts(
  pattern: readonly ReceiverArgument[],
): Map<number, number> | undefined {
  const counts = new Map<number, number>();
  let remaining = 1024;
  function countParameter({ head, args }: ReceiverArgument): void {
    if (--remaining < 0) return;
    if (typeof head === 'number') counts.set(head, (counts.get(head) ?? 0) + 1);
    args?.forEach(countParameter);
  }
  pattern.forEach(countParameter);
  if (remaining >= 0) return counts;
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
