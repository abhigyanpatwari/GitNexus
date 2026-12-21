import type Parser from 'tree-sitter';
import type { ParsedFile } from 'gitnexus-shared';
import { MAX_FOLD_LENGTH, type Operand } from '../../route-extractors/constant-resolver.js';
import { extractFrameworkRouteFacts as collectFacts } from '../../route-extractors/framework-route-facts.js';
import type { RequestLocations } from '../../route-extractors/request-site.js';
import type {
  FrameworkPaths,
  FrameworkRouteFacts,
} from '../../route-extractors/framework-route-types.js';
import { plainString } from '../../route-extractors/data-route-table.js';
import { dottedNameOf, parseJsConstOperands } from './js-const-resolver.js';
import { normalizeExtractedRoutePath } from '../../route-extractors/route-path.js';
import {
  createLexicalBindings,
  TRANSPARENT_EXPRESSION_TYPES,
  transparentInner,
  type LexicalBindings,
} from '../../route-extractors/lexical-bindings.js';
import { decodeIdentifierEscapes } from '../../utils/ecmascript-literals.js';

type Node = Parser.SyntaxNode;
type Constant = string | ReadonlyMap<string, string>;
type BindingLookup = (site: Node, name: string) => string | undefined;
interface ModuleConstants {
  values: ReadonlyMap<string, Constant>;
  bindingAt: BindingLookup;
  /** Whether the site runs before the let, const or class declaration of the name. */
  inDeadZoneAt: (site: Node, name: string) => boolean;
}
const EMPTY_CONSTANTS: ModuleConstants = {
  values: new Map(),
  bindingAt: () => undefined,
  inDeadZoneAt: () => false,
};

function unwrap(node: Node | null): Node | null {
  while (node && TRANSPARENT_EXPRESSION_TYPES.has(node.type)) node = transparentInner(node);
  return node;
}

/** Validate every key, including keys that member syntax cannot address. */
function tableKey(key: Node | null): string | null {
  if (key?.type === 'property_identifier') return decodeIdentifierEscapes(key.text);
  return key?.type === 'string' ? plainString(key) : null;
}

function readTableMember(
  member: Node,
  keys: Set<string>,
  prefix: string | null,
  leaves: Map<string, string>,
  depth: number,
): boolean {
  if (member.type === 'comment') return true;
  if (member.type !== 'pair') return false;
  const key = tableKey(member.childForFieldName('key'));
  const value = unwrap(member.childForFieldName('value'));
  if (key === null || key === '__proto__' || keys.has(key) || !value) return false;
  keys.add(key);
  // Quoted keys containing a dot cannot be read with a dotted member chain.
  const path = prefix !== null && !key.includes('.') ? `${prefix}.${key}` : null;
  if (value.type === 'object') return readTable(value, path, leaves, depth + 1);
  if (path !== null) {
    const literal = plainString(value);
    if (literal !== null) leaves.set(path, literal);
  }
  return true;
}

/** A spread, accessor, duplicate or prototype setter can replace an apparent string leaf. */
function readTable(
  table: Node,
  prefix: string | null,
  leaves: Map<string, string>,
  depth = 0,
): boolean {
  if (depth > 8) return false;
  const keys = new Set<string>();
  return table.namedChildren.every((member) =>
    readTableMember(member, keys, prefix, leaves, depth),
  );
}

/** The outermost member read a name heads (`T` in `T.A.B` → `T.A.B`). */
function outermostMember(node: Node): Node {
  let current = node;
  while (
    current.parent?.type === 'member_expression' &&
    current.parent.childForFieldName('object')?.id === current.id
  )
    current = current.parent;
  return current;
}

/** Whether `child` is `parent`'s field `field`. */
const isField = (parent: Node, field: string, child: Node): boolean =>
  parent.childForFieldName(field)?.id === child.id;

/**
 * Whether a member read is actually a write target. The read is first lifted
 * out of whatever can hold an assignment target without changing which
 * location it names (parentheses and TS wrappers, destructuring patterns, a
 * pattern default's left side, a rest element). Then the enclosing node
 * decides: the left side of `=`, `+=` and similar, or of `for (… in/of …)`;
 * the operand of `++`/`--`; or the operand of `delete`. That covers
 * `T.A = x`, `[T.A] = xs`, `({ k: T.A } = o)`, `for (T.A of xs)`,
 * `for ([T.A] of xs)` and `delete T.A`, while `for (x of [T.A])` stays a read.
 */
function isWriteTarget(read: Node): boolean {
  let target = read;
  for (let parent = target.parent; parent; parent = target.parent) {
    const lift =
      TRANSPARENT_EXPRESSION_TYPES.has(parent.type) ||
      parent.type === 'array_pattern' ||
      parent.type === 'object_pattern' ||
      parent.type === 'rest_pattern' ||
      (parent.type === 'pair_pattern' && isField(parent, 'value', target)) ||
      (parent.type === 'assignment_pattern' && isField(parent, 'left', target));
    if (!lift) break;
    target = parent;
  }
  const parent = target.parent;
  if (!parent) return false;
  switch (parent.type) {
    case 'assignment_expression':
    case 'augmented_assignment_expression':
    case 'for_in_statement':
      return isField(parent, 'left', target);
    case 'update_expression':
      return isField(parent, 'argument', target);
    case 'unary_expression':
      return (
        parent.children.some((child) => child.type === 'delete') &&
        isField(parent, 'argument', target)
      );
    default:
      return false;
  }
}

interface Declaration {
  id: string;
  name: Node;
  value: Node;
  leaves?: Map<string, string>;
}

/** The binding a reference starts at: `T` for `T.A`. */
function baseOf(name: string): string {
  const dot = name.indexOf('.');
  return dot < 0 ? name : name.slice(0, dot);
}

function referenceValue(spelling: string, site: Node, constants: ModuleConstants): string | null {
  const name = decodeIdentifierEscapes(spelling);
  const dot = name.indexOf('.');
  const base = baseOf(name);
  // Supported expressions introduce no scopes. All their operands have the same lexical site.
  const id = constants.bindingAt(site, base);
  const value = id && constants.values.get(id);
  if (dot < 0) return typeof value === 'string' ? value : null;
  if (typeof value !== 'object') return null;
  return value.get(name) ?? null;
}

/** Each operand must denote a string. Consumer-side placeholders cannot prove a registration. */
function foldString(
  operands: readonly Operand[],
  site: Node,
  constants: ModuleConstants,
): string | null {
  let path = '';
  for (const operand of operands) {
    const part =
      operand.kind === 'literal' ? operand.value : referenceValue(operand.name, site, constants);
    if (part === null || path.length + part.length > MAX_FOLD_LENGTH) return null;
    path += part;
  }
  return path;
}

const REFERENCE_TYPES = ['identifier', 'shorthand_property_identifier'];

function declarationOf(
  declarator: Node,
  exported: boolean,
  spellings: ReadonlyMap<string, string | null>,
  lexical: LexicalBindings,
): Declaration | null {
  const name = declarator.childForFieldName('name');
  const value = unwrap(declarator.childForFieldName('value'));
  if (name?.type !== 'identifier' || !value || value.hasError) return null;
  const canonical = decodeIdentifierEscapes(name.text);
  if (spellings.get(canonical) === null) return null;
  const id = lexical.bindingId(name);
  if (!id || lexical.ambiguous(id)) return null;
  if (value.type !== 'object') return { id, name, value };
  const leaves = new Map<string, string>();
  return !exported && readTable(value, canonical, leaves) ? { id, name, value, leaves } : null;
}

/**
 * The string members of an enum, keyed `E.X`. A member with another value, or one that reads a
 * name (`Y = X`), is no leaf; a duplicate or a member of another shape declines the enum.
 */
function readEnum(body: Node, prefix: string, leaves: Map<string, string>): boolean {
  const keys = new Set<string>();
  return body.namedChildren.every((member) => {
    if (member.type === 'comment') return true;
    const assignment = member.type === 'enum_assignment';
    const key = tableKey(assignment ? member.childForFieldName('name') : member);
    if (key === null || keys.has(key) || (!assignment && member.type !== 'property_identifier'))
      return false;
    keys.add(key);
    const literal = assignment ? plainString(unwrap(member.childForFieldName('value'))) : null;
    // `E.__proto__` reads the prototype of the enum object, whatever string the member holds.
    if (literal !== null && !key.includes('.') && key !== '__proto__')
      leaves.set(`${prefix}.${key}`, literal);
    return true;
  });
}

function enumDeclarationOf(
  declaration: Node,
  spellings: ReadonlyMap<string, string | null>,
  lexical: LexicalBindings,
): Declaration | null {
  const name = declaration.childForFieldName('name');
  const body = declaration.childForFieldName('body');
  if (name?.type !== 'identifier' || !body || declaration.hasError) return null;
  const canonical = decodeIdentifierEscapes(name.text);
  if (spellings.get(canonical) === null) return null;
  const id = lexical.bindingId(name);
  if (!id || lexical.ambiguous(id)) return null;
  const leaves = new Map<string, string>();
  return readEnum(body, canonical, leaves) ? { id, name, value: body, leaves } : null;
}

/** Parsed scopes retain the written spelling. Conflicting spellings can hide a shadow. */
function bindingSpellings(parsed: ParsedFile): Map<string, string | null> {
  const names = new Map<string, string | null>();
  if (!parsed.scopes.some((scope) => scope.nameClaims?.some((claim) => claim.name.includes('\\'))))
    return names;
  for (const scope of parsed.scopes) {
    for (const { name } of scope.nameClaims ?? []) {
      const canonical = decodeIdentifierEscapes(name);
      const prior = names.get(canonical);
      names.set(canonical, prior === undefined || prior === name ? name : null);
    }
  }
  return names;
}

/** The constants one top-level statement declares: an enum, or the declarators of a `const`. */
function statementDeclarations(
  statement: Node,
  spellings: ReadonlyMap<string, string | null>,
  lexical: LexicalBindings,
): Declaration[] {
  const exported = statement.type === 'export_statement';
  const declaration = exported ? statement.childForFieldName('declaration') : statement;
  if (declaration?.type === 'enum_declaration') {
    // An exported enum can be changed by the modules that import it, like an exported table.
    const entry = exported ? null : enumDeclarationOf(declaration, spellings, lexical);
    return entry ? [entry] : [];
  }
  if (declaration?.type !== 'lexical_declaration' || declaration.child(0)?.type !== 'const')
    return [];
  return declaration.namedChildren
    .map((declarator) => declarationOf(declarator, exported, spellings, lexical))
    .filter((entry) => entry !== null);
}

function moduleDeclarations(
  root: Node,
  spellings: ReadonlyMap<string, string | null>,
  lexical: LexicalBindings,
): Declaration[] {
  return root.namedChildren.flatMap((statement) =>
    statementDeclarations(statement, spellings, lexical),
  );
}

/** A table stays private only while all references read known string leaves. */
function trustedTables(root: Node, declarations: Declaration[], bindingAt: BindingLookup) {
  const tables = new Map<string, Declaration>();
  for (const entry of declarations)
    if (entry.leaves) tables.set(decodeIdentifierEscapes(entry.name.text), entry);
  if (!tables.size) return tables;
  for (const name of root.descendantsOfType(REFERENCE_TYPES)) {
    const spelling = decodeIdentifierEscapes(name.text);
    const entry = tables.get(spelling);
    if (!entry || entry.name.id === name.id || bindingAt(name, spelling) !== entry.id) continue;
    const read = outermostMember(name);
    if (read.parent?.type === 'type_query') continue;
    const dotted = read.id === name.id ? null : dottedNameOf(read);
    if (!dotted || !entry.leaves?.has(decodeIdentifierEscapes(dotted)) || isWriteTarget(read))
      tables.delete(spelling);
  }
  return tables;
}

/** Whether a site runs before the `let`, `const` or `class` declaration of a name. */
function deadZoneLookup(
  spellings: ReadonlyMap<string, string | null>,
  lexical: LexicalBindings,
): (site: Node, canonical: string) => boolean {
  return (site, canonical) => {
    const written = spellings.get(canonical);
    return written !== null && lexical.inDeadZone(site, written ?? canonical);
  };
}

function moduleValues(root: Node, parsed: ParsedFile, lexical: LexicalBindings): ModuleConstants {
  const values = new Map<string, Constant>();
  const spellings = bindingSpellings(parsed);
  const bindingAt: BindingLookup = (site, canonical) => {
    const written = spellings.get(canonical);
    return written === null ? undefined : lexical.bindingId(site, written ?? canonical, true);
  };
  const constants = { values, bindingAt, inDeadZoneAt: deadZoneLookup(spellings, lexical) };
  const declarations = moduleDeclarations(root, spellings, lexical);
  const tables = trustedTables(root, declarations, bindingAt);
  // Initializers run in source order. Materializing each once also propagates an unavailable
  // value through all of its aliases, without walking a dependency chain at each use.
  for (const { id, name, value, leaves } of declarations) {
    if (leaves) {
      if (!tables.has(decodeIdentifierEscapes(name.text))) continue;
      const knownInputs = value.descendantsOfType(REFERENCE_TYPES).every((ref) => {
        const dep = bindingAt(ref, decodeIdentifierEscapes(ref.text));
        return dep !== undefined && values.has(dep);
      });
      if (knownInputs) values.set(id, leaves);
    } else {
      const operands = parseJsConstOperands(value);
      const folded = operands && foldString(operands, value, constants);
      if (folded !== null) values.set(id, folded);
    }
  }
  return constants;
}

const NAME_START = /^[$_\p{ID_Start}]$/u;
const NAME_PART = /^[$‌‍\p{ID_Continue}]$/u;
/** Express 5 reads `(`, `)`, `[`, `]`, `+`, `?` and `!` outside an escape as syntax errors. */
const RESERVED = new Set('()[]+?!}');
/** One path-to-regexp 8 route path holds at most this many combinations of its optional groups. */
const MAX_COMBINATIONS = 256;
/** Each nested group adds a combination, so a path nested deeper than the limit exceeds it. */
const MAX_NESTING = MAX_COMBINATIONS;

/** A group (`{...}`) holds parts; text and a named capture (`:name`, `*name`) are single parts. */
type PathPart = 'text' | 'capture' | PathPart[];
interface Cursor {
  readonly chars: readonly string[];
  at: number;
}

function readQuotedName(cursor: Cursor): boolean {
  let length = 0;
  cursor.at++;
  while (cursor.at < cursor.chars.length) {
    const char = cursor.chars[cursor.at];
    cursor.at++;
    if (char === '"') return length > 0;
    if (char === '\\') cursor.at++;
    length++;
  }
  return false;
}

/** A name after `:` or `*`: an identifier, or a quoted string. */
function readName(cursor: Cursor): boolean {
  const first = cursor.chars[cursor.at];
  if (first === '"') return readQuotedName(cursor);
  if (first === undefined || !NAME_START.test(first)) return false;
  cursor.at++;
  while (cursor.at < cursor.chars.length && NAME_PART.test(cursor.chars[cursor.at])) cursor.at++;
  return true;
}

function readPart(
  cursor: Cursor,
  char: string,
  afterText: boolean,
  depth: number,
): PathPart | null {
  if (char === '{') return depth < MAX_NESTING ? readParts(cursor, depth + 1) : null;
  if (RESERVED.has(char)) return null;
  if (char === '\\') {
    // An escape that ends the path has nothing to escape. It makes a text run of its own, and the
    // parser fails on a run that starts with it; after other text it is only appended to it.
    if (cursor.at >= cursor.chars.length && !afterText) return null;
    cursor.at++;
    return 'text';
  }
  if (char === ':' || char === '*') return readName(cursor) ? 'capture' : null;
  return 'text';
}

/**
 * The parts of a path, or of one group when `depth` is above 0; `null` when the text does not parse
 * or nests its groups deeper than a path may.
 */
function readParts(cursor: Cursor, depth: number): PathPart[] | null {
  const parts: PathPart[] = [];
  while (cursor.at < cursor.chars.length) {
    const char = cursor.chars[cursor.at];
    cursor.at++;
    if (char === '}' && depth > 0) return parts;
    const part = readPart(cursor, char, parts.at(-1) === 'text', depth);
    if (part === null) return null;
    parts.push(part);
  }
  return depth > 0 ? null : parts;
}

/** How many combinations the groups give, counted without enumerating and capped past the limit. */
function combinationCount(parts: readonly PathPart[]): number {
  let count = 1;
  for (const part of parts) {
    if (typeof part !== 'string') count *= 1 + combinationCount(part);
    if (count > MAX_COMBINATIONS) return MAX_COMBINATIONS + 1;
  }
  return count;
}

/**
 * Calls `emit` with each combination of the optional groups; stops when `emit` says false. At a
 * group the path forks in two, and both are followed to the end: the group taken (each of its own
 * combinations, then the rest of the path) and the group left out (the rest of the path directly
 * after what came before the group).
 */
function everyCombination(
  parts: readonly PathPart[],
  from: number,
  sequence: ('text' | 'capture')[],
  emit: (sequence: readonly ('text' | 'capture')[]) => boolean,
): boolean {
  for (let index = from; index < parts.length; index++) {
    const part = parts[index];
    if (typeof part === 'string') {
      sequence.push(part);
      continue;
    }
    const rest = index + 1;
    const groupTaken = everyCombination(part, 0, sequence.slice(), (inner) =>
      everyCombination(parts, rest, inner.slice(), emit),
    );
    const groupLeftOut = (): boolean => everyCombination(parts, rest, sequence, emit);
    return groupTaken && groupLeftOut();
  }
  return emit(sequence);
}

/** Two captures need text between them in every combination of the groups. */
const capturesSeparated = (sequence: readonly string[]): boolean =>
  !sequence.some((part, index) => part === 'capture' && sequence[index - 1] === 'capture');

/**
 * Whether registering the route path throws on Express 5 (router 2, path-to-regexp 8), by the
 * grammar of its path parser: a backslash escapes the next character; `(`, `)`, `[`, `]`, `+`,
 * `?`, `!` and an unmatched `}` are syntax errors; `{` opens an optional group that must close;
 * `:` and `*` need a name, bare or quoted; two captures need text between them in every
 * combination of the groups; a path has at most 256 combinations. Trailing slashes are dropped
 * first, as the router does without strict routing.
 */
export function expressFiveRejects(path: string): boolean {
  let end = path.length;
  while (end > 1 && path[end - 1] === '/') end--;
  const parts = readParts({ chars: Array.from(path.slice(0, end)), at: 0 }, 0);
  // The limit is applied before any combination is enumerated: past it the path throws anyway.
  if (parts === null || combinationCount(parts) > MAX_COMBINATIONS) return true;
  return !everyCombination(parts, 0, [], capturesSeparated);
}

/**
 * Express 4 reads a parameter name as `\w+`, Express 5 as an identifier. A name is portable only
 * when both read it alike: `:índice` and `:$id` are parameters for Express 5 and plain text for
 * Express 4. A FOLDED path with such a name is withheld for either version.
 */
function portableParameterName(name: string | undefined): boolean {
  return name !== undefined && /^[A-Za-z_]\w*$/.test(name);
}

/**
 * A path Express 5 accepts that Express 4 reads the same way: no escape, wildcard or group (their
 * meaning differs between the majors) and parameter names both majors take alike.
 */
function readAlike(path: string): boolean {
  if (/[\\*{}]/u.test(path)) return false;
  const names = path.matchAll(/:([$_\p{ID_Start}][$‌‍\p{ID_Continue}]*)?/gu);
  return [...names].every((parameter) => portableParameterName(parameter[1]));
}

/** Express 4 reads `?` after a parameter as optional; Express 5 rejects it. */
const optionalParameterPath = (path: string): boolean =>
  path.includes('?') &&
  path
    .slice(1)
    .split('/')
    .every((segment) => /^(?:[\p{L}\p{M}\p{N}_~-]+|:\w+\??)$/u.test(segment));

type ExpressClass = 'portable' | 'unknown' | 'optional-parameter' | 'unverified';

/**
 * What the two Express majors do with a route path. Express 5 rejects it: Express 4 reads an
 * optional parameter (`optional-parameter`), or Express 4 may read it differently
 * (`unverified`). Express 5 accepts it: both read it alike (`portable`) or differently
 * (`unknown`: `/v{1}`, `/files/*name`, `/:índice`).
 */
function expressClassOf(path: string): ExpressClass {
  if (expressFiveRejects(path))
    return optionalParameterPath(path) ? 'optional-parameter' : 'unverified';
  return readAlike(path) ? 'portable' : 'unknown';
}

/** A registration whose path is read before its declaration has run throws, whatever the framework. */
const THROWS: FrameworkPaths = { hono: [], express: 'throws' };

function readsBeforeDeclaration(
  operands: readonly Operand[],
  site: Node,
  constants: ModuleConstants,
): boolean {
  return operands.some(
    (operand) =>
      operand.kind === 'ref' &&
      constants.inDeadZoneAt(site, baseOf(decodeIdentifierEscapes(operand.name))),
  );
}

function frameworkPathsOf(path: string): FrameworkPaths {
  // Both routers can distinguish duplicate or trailing slashes. A normalized key could
  // point to the wrong handler. An empty list keeps a successful fluent call's receiver.
  const paths = normalizeExtractedRoutePath(path, null) === path ? [path] : [];
  const expressClass = expressClassOf(path);
  return expressClass === 'portable' ? paths : { hono: paths, express: expressClass };
}

export function extractFrameworkRouteFacts(
  tree: Parser.Tree,
  parsed: ParsedFile,
  lineOffset = 0,
  lexical: LexicalBindings = createLexicalBindings(parsed, lineOffset, tree.rootNode),
  locations?: RequestLocations,
): FrameworkRouteFacts {
  // Literal routes and non-registration Map reads pay no module scan.
  let constants: ModuleConstants | undefined;
  const constantPaths = (node: Node): FrameworkPaths | null => {
    const expression = unwrap(node);
    if (!expression || expression.hasError) return null;
    const operands = parseJsConstOperands(expression);
    if (!operands) return null;
    if (operands.some((operand) => operand.kind === 'ref'))
      constants ??= moduleValues(tree.rootNode, parsed, lexical);
    const available = constants ?? EMPTY_CONSTANTS;
    // Evaluating the path throws before the registration runs (the temporal dead zone).
    if (readsBeforeDeclaration(operands, expression, available)) return THROWS;
    const path = foldString(operands, expression, available);
    return path?.startsWith('/') ? frameworkPathsOf(path) : null;
  };
  // A path read from another file is matched to its import by name; another spelling of the
  // same name (`\u0055` for `U`) may declare a shadow the parsed scopes do not connect.
  let spellings: ReadonlyMap<string, string | null> | undefined;
  const conflictingSpelling = (name: Node): boolean => {
    spellings ??= bindingSpellings(parsed);
    return spellings.get(decodeIdentifierEscapes(name.text)) === null;
  };
  return collectFacts(
    tree,
    parsed,
    lineOffset,
    lexical,
    constantPaths,
    expressFiveRejects,
    locations,
    conflictingSpelling,
  );
}
