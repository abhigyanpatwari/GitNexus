/**
 * Which argument of an R call names what the call defines or imports.
 *
 * `R_QUERIES` captures every string-valued argument of `setClass`,
 * `setRefClass`, `setGeneric` and `setMethod`, and the scope query captures every
 * identifier- or string-valued argument of `library`, `require` and `source` and
 * every string argument of `setClass`/`setRefClass`. Only one of them is the
 * definition's name or the import's source; the rest are `contains = "VIRTUAL"`,
 * `valueClass = "numeric"`, the class slot of `setMethod("show", "Foo", ...)`,
 * `lib.loc = libO`, and so on. The choice is made here, in code, rather than in the
 * query: a tree-sitter query can only skip an unbounded run of leading
 * comments and named arguments with a repeated sibling group, and that costs
 * time quadratic in the argument count on every call in the file (a single
 * `list(a0 = 0, ...)` with 16000 arguments took 18s). This check is linear: it
 * reads each argument list once and caches the answer.
 *
 * R matches arguments by name first, then positionally. The naming argument is
 * therefore the argument spelled with the call's first formal (`Class = "A"`),
 * or, when no argument anywhere in the list is spelled that way, the first
 * unnamed argument. Comments, commas and other named arguments may precede it,
 * and a `Class = ...` after an unnamed argument takes the formal from it, so
 * `setClass(a = "Q", "B", Class = "A")` names `A` only.
 *
 * A formal may be spelled bare, in backticks or in quotes (`Class`, `` `Class` ``,
 * `"Class"`); all name the same argument. Partial matching of an abbreviated
 * name (`Cl = "A"`) is modelled for the methods-package calls (`setClass`, `setRefClass`,
 * `setGeneric`, `setMethod`, `new`; see {@link getRMatchedArgument}); for `library`, `require`
 * and `source` a possible abbreviation rules out a positional guess. All of these calls are matched
 * bare or qualified with the package that exports them, `methods::` for the methods-package calls
 * and `base::` for the import calls ({@link rBaseCalleeName}).
 *
 * The same matching decides which unnamed argument carries a class's members by position:
 * `setClass("A", representation(x = "numeric"))` (the second formal, `representation`),
 * `setRefClass("A", list(x = "numeric"))` (`fields`) and `R6Class("X", list(...))` (`public`).
 * See {@link rPositionalMemberFormal}.
 */

import type { SyntaxNode } from '../../utils/ast-helpers.js';
import type { CaptureMap } from '../../language-provider.js';

/** The first formal of each call whose first argument names what it defines or imports. */
const NAMING_FORMAL: Readonly<Record<string, string>> = {
  setClass: 'Class',
  setRefClass: 'Class',
  setGeneric: 'name',
  setMethod: 'f',
  library: 'package',
  require: 'package',
  source: 'file',
};

/** An argument's name with one pair of surrounding backticks or quotes removed. */
function argumentNameText(name: SyntaxNode): string {
  const text = name.text;
  if (text.length >= 2) {
    const first = text[0];
    if ((first === '`' || first === '"' || first === "'") && text[text.length - 1] === first) {
      return text.slice(1, -1);
    }
  }
  return text;
}

/**
 * The formal an argument's name node spells, with one pair of surrounding backticks or quotes
 * removed: `methods`, `` `methods` `` and `"methods"` are the same name to R.
 */
export function rArgumentName(name: SyntaxNode): string {
  return argumentNameText(name);
}

/**
 * Per tree, per (argument list, formal): the id of the unnamed argument that takes
 * the formal, or null when none does. One pass over the argument list answers every
 * later match in that list in constant time. Looking backwards from each match
 * instead is quadratic in the number of preceding comments (sibling lookup is
 * linear in the sibling's position), so the list is read forwards, once.
 */
const namingArgumentIds = new WeakMap<object, Map<string, number | null>>();

function namingUnnamedArgumentId(argumentList: SyntaxNode, formal: string): number | null {
  let perTree = namingArgumentIds.get(argumentList.tree);
  if (perTree === undefined) {
    perTree = new Map();
    namingArgumentIds.set(argumentList.tree, perTree);
  }
  const key = `${argumentList.id}:${formal}`;
  const cached = perTree.get(key);
  if (cached !== undefined) return cached;

  // A name anywhere in the list can take the formal before R tries positional matching.
  let found: number | null = null;
  for (const child of argumentList.namedChildren) {
    if (child.type !== 'argument') continue; // comment, comma
    const name = child.childForFieldName('name');
    if (name === null) {
      found ??= child.id;
    } else {
      const text = argumentNameText(name);
      if (text.length > 0 && formal.startsWith(text)) {
        found = null;
        break;
      }
    }
  }
  perTree.set(key, found);
  return found;
}

/** Per tree, per (argument list, formals): what each formal is bound to, or null when ambiguous. */
const matchedArguments = new WeakMap<object, Map<string, ReadonlyMap<string, SyntaxNode> | null>>();
const formalsIds = new WeakMap<readonly string[], number>();
let formalsIdCount = 0;

function formalsId(formals: readonly string[]): number {
  let id = formalsIds.get(formals);
  if (id === undefined) {
    id = formalsIdCount++;
    formalsIds.set(formals, id);
  }
  return id;
}

/**
 * Which argument R binds to each formal of a function whose formals are `formals`, in order.
 * R matches in three passes: a name that spells a formal binds it; then a name that is a prefix
 * of exactly one still-free formal ahead of `...` binds that one (`Cla = "A"` is `Class`); then
 * the unnamed arguments fill the free formals in order, up to `...`. A name that is a prefix of
 * several free formals, or two names abbreviating one formal, is an error in R: the answer is
 * null and no argument is bound. A name that matches no formal goes to `...` and binds nothing.
 * Computed once per argument list and cached, so asking for several formals stays linear.
 */
function matchRArguments(
  argumentList: SyntaxNode,
  formals: readonly string[],
): ReadonlyMap<string, SyntaxNode> | null {
  let perTree = matchedArguments.get(argumentList.tree);
  if (perTree === undefined) {
    perTree = new Map();
    matchedArguments.set(argumentList.tree, perTree);
  }
  const key = `${argumentList.id}:${formalsId(formals)}`;
  const cached = perTree.get(key);
  if (cached !== undefined) return cached;

  const bound = new Map<string, SyntaxNode>();
  const named: { node: SyntaxNode; text: string }[] = [];
  const unnamed: SyntaxNode[] = [];
  for (const child of argumentList.namedChildren) {
    if (child.type !== 'argument') continue; // comment, comma
    const name = child.childForFieldName('name');
    if (name === null) {
      unnamed.push(child);
      continue;
    }
    const text = argumentNameText(name);
    if (text !== '...' && formals.includes(text)) {
      if (!bound.has(text)) bound.set(text, child);
    } else {
      named.push({ node: child, text });
    }
  }

  const dots = formals.indexOf('...');
  const partial = formals.slice(0, dots === -1 ? formals.length : dots);
  const claimed = new Map<string, SyntaxNode>();
  let ambiguous = false;
  for (const { node, text } of named) {
    if (text.length === 0) continue;
    const candidates = partial.filter((formal) => !bound.has(formal) && formal.startsWith(text));
    if (candidates.length === 0) continue;
    const [only] = candidates;
    if (candidates.length > 1 || only === undefined || claimed.has(only)) {
      ambiguous = true;
      break;
    }
    claimed.set(only, node);
  }

  let result: Map<string, SyntaxNode> | null = null;
  if (!ambiguous) {
    for (const [formal, node] of claimed) bound.set(formal, node);
    let next = 0;
    for (const formal of formals) {
      if (formal === '...') break;
      if (bound.has(formal)) continue;
      const node = unnamed[next++];
      if (node === undefined) break;
      bound.set(formal, node);
    }
    result = bound;
  }
  perTree.set(key, result);
  return result;
}

/**
 * The argument R would match to `target` in a call to a function whose formals are
 * `formals`, in order (`matchRArguments`): by exact name, by a unique abbreviation of it, else
 * by position. Returns null when no argument reaches `target`, or when an ambiguous
 * abbreviation makes the call an error in R. Linear in the argument count.
 */
export function getRMatchedArgument(
  argumentList: SyntaxNode,
  formals: readonly string[],
  target: string,
): SyntaxNode | null {
  return matchRArguments(argumentList, formals)?.get(target) ?? null;
}

/** `setClass`'s formals, in order (methods package). */
export const SET_CLASS_FORMALS: readonly string[] = [
  'Class',
  'representation',
  'prototype',
  'contains',
  'validity',
  'access',
  'where',
  'version',
  'sealed',
  'package',
  'S3methods',
  'slots',
];

/** `setRefClass`'s formals, in order (methods package). */
export const SET_REF_CLASS_FORMALS: readonly string[] = [
  'Class',
  'fields',
  'contains',
  'methods',
  'where',
  'inheritPackage',
  '...',
];

/** `R6Class`'s formals, in order (R6 package). */
export const R6_CLASS_FORMALS: readonly string[] = [
  'classname',
  'public',
  'private',
  'active',
  'inherit',
  'lock_objects',
  'class',
  'portable',
  'lock_class',
  'cloneable',
  'parent_env',
  'lock',
];

/** `setGeneric`'s formals, in order (methods package). */
export const SET_GENERIC_FORMALS: readonly string[] = [
  'name',
  'def',
  'where',
  'package',
  'valueClass',
  'useAsDefault',
  'genericFunction',
  'simpleInheritanceOnly',
  'signature',
];

/** `setMethod`'s formals, in order (methods package). */
export const SET_METHOD_FORMALS: readonly string[] = [
  'f',
  'signature',
  'definition',
  'where',
  'valueClass',
  'sealed',
];

/** `new`'s formals (methods package). */
const NEW_FORMALS: readonly string[] = ['Class', '...'];

/**
 * The methods-package calls whose naming argument is matched the way R matches it, abbreviated
 * names included. The import calls (`library`, `require`, `source`) keep the conservative rule
 * of {@link namingUnnamedArgumentId}: an abbreviation that could take the position rules it out.
 */
const CLASS_CALL_FORMALS: Readonly<Record<string, readonly string[]>> = {
  setClass: SET_CLASS_FORMALS,
  setRefClass: SET_REF_CLASS_FORMALS,
  setGeneric: SET_GENERIC_FORMALS,
  setMethod: SET_METHOD_FORMALS,
  new: NEW_FORMALS,
};

/**
 * The package that exports each function the provider reads under a `::` qualifier. R looks
 * `pkg::name` up among the exports of `pkg` only, so `base::setClass(...)` and
 * `methods::library(...)` are errors, not calls of these functions.
 */
const EXPORTING_PACKAGE: Readonly<Record<string, 'base' | 'methods'>> = {
  setClass: 'methods',
  setRefClass: 'methods',
  setGeneric: 'methods',
  setMethod: 'methods',
  new: 'methods',
  library: 'base',
  require: 'base',
  source: 'base',
};

/** Whether `qualifier::name` is one of the functions above. */
function isRExportedBy(qualifier: string, name: string): boolean {
  return Object.hasOwn(EXPORTING_PACKAGE, name) && EXPORTING_PACKAGE[name] === qualifier;
}

/**
 * The name of the function `call` calls when it is written bare (`setClass(...)`) or qualified
 * with the package that exports it (`methods::setClass(...)`, `base::library(...)`), else null.
 * `mypkg::setClass(...)` is a function of that package, not the methods one, and `:::` is not
 * read.
 */
export function rBaseCalleeName(call: SyntaxNode): string | null {
  if (call.type !== 'call') return null;
  const callee = call.childForFieldName('function');
  if (callee?.type === 'identifier') return callee.text;
  if (callee?.type !== 'namespace_operator') return null;
  const qualifier = callee.childForFieldName('lhs');
  const name = callee.childForFieldName('rhs');
  if (qualifier?.type !== 'identifier' || name?.type !== 'identifier') return null;
  if (callee.children.some((child) => child.type === ':::')) return null;
  return isRExportedBy(qualifier.text, name.text) ? name.text : null;
}

/**
 * The callee of a call-matching query pattern, bare or qualified with `::`: the capture `@name`
 * is the function's own name in both. The qualifier is captured as `@_qual` and is NOT tested in
 * the query (a predicate on a capture that a bare callee leaves unset never passes);
 * {@link isRForeignQualifier} drops the matches whose qualifier does not export the name.
 * The caller adds the `#match?` on the capture.
 */
export function rCalleePattern(capture: string): string {
  return `[
    (identifier) @${capture}
    (namespace_operator
      lhs: (identifier) @_qual
      operator: "::"
      rhs: (identifier) @${capture})
  ]`;
}

/** Whether a match's `@_qual` capture names a package that does not export the qualified name. */
function isRForeignQualifier(qualifier: SyntaxNode | undefined): boolean {
  if (qualifier === undefined) return false;
  const name = qualifier.parent?.childForFieldName('rhs');
  return !name || !isRExportedBy(qualifier.text, name.text);
}

/** The formal whose value lists a class's members, and the formals of the call that has it. */
interface MemberFormal {
  readonly formals: readonly string[];
  readonly members: 'public' | 'representation' | 'fields';
}

/** Per class-declaring call: the formal a positional list of members is bound to. */
const MEMBER_FORMAL: Readonly<Record<string, MemberFormal>> = {
  R6Class: { formals: R6_CLASS_FORMALS, members: 'public' },
  setClass: { formals: SET_CLASS_FORMALS, members: 'representation' },
  setRefClass: { formals: SET_REF_CLASS_FORMALS, members: 'fields' },
};

/** The name of a class-declaring call: its bare or `methods::` callee, or `R6::R6Class`. */
function memberCallName(call: SyntaxNode): string | null {
  const callee = call.type === 'call' ? call.childForFieldName('function') : null;
  if (
    callee?.type === 'namespace_operator' &&
    callee.childForFieldName('lhs')?.text === 'R6' &&
    callee.childForFieldName('rhs')?.text === 'R6Class'
  ) {
    return 'R6Class';
  }
  return rBaseCalleeName(call);
}

/** The unnamed argument of a class-declaring call that carries its member list, and its formal. */
interface PositionalMembers {
  readonly id: number;
  readonly formal: string;
}

/** Per tree, per argument list id: the positional member argument of that list, or null. */
const positionalMemberArguments = new WeakMap<object, Map<number, PositionalMembers | null>>();

/** The one argument of `argumentList` that R matches to the call's member formal, by position. */
function positionalMemberArgument(argumentList: SyntaxNode): PositionalMembers | null {
  let perTree = positionalMemberArguments.get(argumentList.tree);
  if (perTree === undefined) {
    perTree = new Map();
    positionalMemberArguments.set(argumentList.tree, perTree);
  }
  const cached = perTree.get(argumentList.id);
  if (cached !== undefined) return cached;

  let found: PositionalMembers | null = null;
  const callName = argumentList.parent ? memberCallName(argumentList.parent) : null;
  const shape =
    callName === null || !Object.hasOwn(MEMBER_FORMAL, callName)
      ? undefined
      : MEMBER_FORMAL[callName];
  if (shape !== undefined) {
    const matched = getRMatchedArgument(argumentList, shape.formals, shape.members);
    // A named argument that spells the formal is the named form, read where it always was.
    if (matched !== null && matched.childForFieldName('name') === null) {
      found = { id: matched.id, formal: shape.members };
    }
  }
  perTree.set(argumentList.id, found);
  return found;
}

/**
 * The formal a class's members are listed under (`public` of `R6Class`, `representation` of
 * `setClass`, `fields` of `setRefClass`) when `argument` carries it by position, else null.
 *
 * `argument` must be unnamed and the one R matches to that formal: named arguments claim their
 * formals first, then the unnamed ones fill the rest in order (`getRMatchedArgument`). The
 * call's first unnamed argument names the class (`Class`, `classname`), so the second one is the
 * member list, `setClass("A", representation(x = "numeric"))`; `setClass(Class = "A",
 * representation(...))` shifts it to the first. A name that may be an abbreviation of a formal
 * before the member formal (`setClass(rep = ..., "A", list(...))`) makes the answer null, as
 * for the naming argument. The third and later positional arguments (`private`, `active`,
 * `contains`, ...) are not read. The answer is computed once per argument list, so the work over
 * a call with many arguments is linear.
 */
export function rPositionalMemberFormal(argument: SyntaxNode): string | null {
  if (argument.type !== 'argument' || argument.childForFieldName('name') !== null) return null;
  const argumentList = argument.parent;
  if (argumentList === null || argumentList.type !== 'arguments') return null;
  const member = positionalMemberArgument(argumentList);
  return member !== null && member.id === argument.id ? member.formal : null;
}

/**
 * Arguments of `library()` / `require()` that change what the call attaches: `exclude` hides
 * names, `include.only` attaches only some, and `character.only` makes the first argument a
 * variable that names the package. The provider models none of them, so a call that spells any
 * of them imports nothing (an edge the call cannot reach is worse than none).
 */
const ATTACH_CHANGING_ARGUMENTS = ['exclude', 'include.only', 'character.only'] as const;

/** Per tree, per argument list: whether it spells one of {@link ATTACH_CHANGING_ARGUMENTS}. */
const attachChangingLists = new WeakMap<object, Map<number, boolean>>();

function spellsAttachChangingArgument(argumentList: SyntaxNode): boolean {
  let perTree = attachChangingLists.get(argumentList.tree);
  if (perTree === undefined) {
    perTree = new Map();
    attachChangingLists.set(argumentList.tree, perTree);
  }
  const cached = perTree.get(argumentList.id);
  if (cached !== undefined) return cached;
  let found = false;
  for (const child of argumentList.namedChildren) {
    if (child.type !== 'argument') continue; // comment, comma
    const name = child.childForFieldName('name');
    if (name === null) continue;
    const argument = argumentNameText(name);
    if (!argument) continue;
    const formal = ATTACH_CHANGING_ARGUMENTS.find((candidate) => candidate.startsWith(argument));
    if (formal === undefined) continue;
    if (formal === 'character.only' && child.childForFieldName('value')?.type === 'false') continue;
    found = true;
    break;
  }
  perTree.set(argumentList.id, found);
  return found;
}

/**
 * True when `argument` (an `argument` node) is the one that names the call's
 * definition, given the call's first `formal`.
 */
export function isRNamingArgument(argument: SyntaxNode, formal: string): boolean {
  const argumentList = argument.parent;
  if (argumentList === null) return false;
  // The methods-package calls are matched as R matches them, abbreviated names included.
  const call = argumentList.type === 'arguments' ? argumentList.parent : null;
  const callee = call === null ? null : rBaseCalleeName(call);
  const formals =
    callee === null || !Object.hasOwn(CLASS_CALL_FORMALS, callee)
      ? undefined
      : CLASS_CALL_FORMALS[callee];
  if (formals !== undefined && formals[0] === formal) {
    return getRMatchedArgument(argumentList, formals, formal)?.id === argument.id;
  }
  const ownName = argument.childForFieldName('name');
  if (ownName !== null) return argumentNameText(ownName) === formal;
  return namingUnnamedArgumentId(argumentList, formal) === argument.id;
}

/**
 * True when a `R_QUERIES` match captured an argument of one of the calls above
 * that is NOT the naming argument, so the definition it would mint is spurious.
 * Matches of any other shape (R6, functions, slots, calls, imports) are never
 * skipped. The legacy `@import` matches are discarded by the parse worker, so
 * they are not considered here.
 */
export function isRNonNamingArgumentCapture(captureMap: CaptureMap): boolean {
  // `mypkg::setClass(...)` is that package's own function, not the methods one.
  if (isRForeignQualifier(captureMap['_qual'])) return true;
  // A member of a list passed by position: kept only when that argument is the member list.
  const positional = captureMap['_positional'];
  if (positional !== undefined) return rPositionalMemberFormal(positional) === null;
  // An unnamed character vector names members only as `fields` (`setRefClass("A", c("a", "b"))`);
  // in `representation` an unnamed string is a superclass.
  const positionalVector = captureMap['_positionalVec'];
  if (positionalVector !== undefined) return rPositionalMemberFormal(positionalVector) !== 'fields';

  const fn = captureMap['_fn'];
  if (fn === undefined) return false;
  const formal = NAMING_FORMAL[fn.text];
  if (formal === undefined) return false;

  // Definitions capture the string's content. Slot matches capture a named
  // argument's identifier and are not ours.
  const captured = captureMap['name'];
  if (captured === undefined || captured.type !== 'string_content') return false;
  const argument = captured.parent?.parent;
  if (argument === undefined || argument === null || argument.type !== 'argument') return false;

  return !isRNamingArgument(argument, formal);
}

/** The captures of a raw tree-sitter match, as the scope emitter sees them. */
interface RawCapture {
  readonly name: string;
  readonly node: SyntaxNode;
}

/** Callee captures of the scope query's naming-argument patterns (`r/query.ts`). */
const SCOPE_CALLEE_CAPTURES: ReadonlySet<string> = new Set(['_s4_decl', '_srcfn', '_libfn']);

/**
 * True when a scope-query match captured an argument of `setClass` /
 * `setRefClass` (`@declaration.name`), `library` / `require` or `source`
 * (`@import.source`) that is NOT the naming argument. The scope query captures
 * every such argument; the emitter drops these matches.
 */
export function isRNonNamingScopeMatch(captures: readonly RawCapture[]): boolean {
  if (isRForeignQualifier(captures.find((c) => c.name === '_qual')?.node)) return true;
  // A method in a list passed by position: kept only when that argument is the member list.
  const positional = captures.find((c) => c.name === '_positional');
  if (positional !== undefined) return rPositionalMemberFormal(positional.node) === null;

  const fn = captures.find((c) => SCOPE_CALLEE_CAPTURES.has(c.name));
  if (fn === undefined) return false;
  const formal = NAMING_FORMAL[fn.node.text];
  if (formal === undefined) return false;

  const captured = captures.find(
    (c) => c.name === 'declaration.name' || c.name === 'import.source',
  );
  if (captured === undefined) return false;
  const argument =
    captured.node.type === 'string_content' ? captured.node.parent?.parent : captured.node.parent;
  if (argument === undefined || argument === null || argument.type !== 'argument') return false;

  // `library(pkg, exclude = ...)` and its two kin attach something other than the package.
  if (formal === 'package' && fn.node.text !== 'source') {
    const argumentList = argument.parent;
    if (argumentList !== null && spellsAttachChangingArgument(argumentList)) return true;
  }

  return !isRNamingArgument(argument, formal);
}
